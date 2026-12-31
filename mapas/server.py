"""Chegoou Mapas: um serviço só para todos os restaurantes. 

  GET /geocode?cidade=&bairro=&rua=&numero=   endereço -> coordenada (dados do Censo 2022, IBGE)
  GET /route/v1/driving/lng,lat;lng,lat       rota (OSRM)
  GET /table/v1/driving/lng,lat;...           tempo entre todos os pontos (OSRM)
  GET /health                                 situação do serviço

Na primeira vez baixa o mapa da região, recorta os ESTADOS atendidos e prepara as rotas. Os endereços de cada cidade são
baixados quando o primeiro pedido dela aparece (ou antes, com a variável CIDADES).
A biblioteca osmium recorta o mapa e a osrm-bindings traz o OSRM.
"""
import csv, difflib, html, io, json, math, os, re, sqlite3, shutil, subprocess, threading, time, unicodedata, urllib.error, urllib.parse, urllib.request, zipfile
from collections import defaultdict, deque
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DATA = Path(os.environ.get('DATA_DIR', '/data'))
MAP_URL = os.environ.get('MAP_URL', 'https://download.geofabrik.de/south-america/brazil/nordeste/nordeste-latest.osm.pbf')
IBGE_URL = os.environ.get('IBGE_URL', 'https://ftp.ibge.gov.br/Cadastro_Nacional_de_Enderecos_para_Fins_Estatisticos/Censo_Demografico_2022/Arquivos_CNEFE/CSV/Municipio/')
STATES = [s.strip().upper() for s in os.environ.get('ESTADOS', 'PE').split(',') if s.strip()]
CITIES = [c.strip() for c in os.environ.get('CIDADES', '').split(',') if c.strip()]
THREADS = os.environ.get('THREADS', '2')          # poucos, para não disputar CPU com o banco
PER_MINUTE = int(os.environ.get('LIMITE_POR_MINUTO', '300'))
OSRM_PORT = 5000
MAX_ATTEMPTS = 2                                  # evita baixar e travar sem parar se faltar memória

log = lambda *a: print(time.strftime('%H:%M:%S'), *a, flush=True)

# ------------------------------------------------------------------ texto
TYPES = {'RUA', 'R', 'AVENIDA', 'AV', 'TRAVESSA', 'TRAV', 'TV', 'ALAMEDA', 'AL', 'PRACA', 'PCA', 'RODOVIA', 'ROD', 'ESTRADA', 'EST', 'LADEIRA', 'BECO', 'VILA', 'LOTEAMENTO', 'LOT', 'BAIRRO'}
SMALL = {'DE', 'DA', 'DO', 'DAS', 'DOS', 'E'}
SHORT = {'PROF': 'PROFESSOR', 'PROFA': 'PROFESSORA', 'DR': 'DOUTOR', 'DRA': 'DOUTORA', 'STA': 'SANTA', 'STO': 'SANTO', 'CEL': 'CORONEL', 'PRES': 'PRESIDENTE', 'GOV': 'GOVERNADOR',
         'PE': 'PADRE', 'ENG': 'ENGENHEIRO', 'MAL': 'MARECHAL', 'GAL': 'GENERAL', 'GEN': 'GENERAL', 'VER': 'VEREADOR', 'DEP': 'DEPUTADO', 'SEN': 'SENADOR', 'CAP': 'CAPITAO', 'TEN': 'TENENTE',
         'N': 'NOSSA', 'SRA': 'SENHORA', 'JD': 'JARDIM', 'PQ': 'PARQUE', 'CONJ': 'CONJUNTO'}

def plain(text):
    text = unicodedata.normalize('NFKD', str(text or '')).encode('ascii', 'ignore').decode().upper()
    return re.sub(r'[^A-Z0-9]+', ' ', text).strip()

def key(text):
    """'R. Prof. José da Silva' -> 'PROFESSOR JOSE SILVA'"""
    words = plain(text).split()
    while len(words) > 1 and words[0] in TYPES: words.pop(0)
    return ' '.join(SHORT.get(w, w) for w in words if w not in SMALL)

def split_street(street, number):
    """Aceita o endereço inteiro no campo da rua: 'Rua X, 120, perto da padaria'."""
    parts = [p.strip() for p in re.split(r'[,;\n]| - ', street or '') if p.strip()]
    name = parts[0] if parts else ''
    digits = re.search(r'\d+', number or '')
    if not digits and len(parts) > 1: digits = re.match(r'(?:n[ºo°.]*\s*)?(\d+)', parts[1], re.I)
    if not digits:
        tail = re.search(r'\s(?:n[ºo°.]*\s*)?(\d+)\s*$', name, re.I)
        if tail and len(key(name[:tail.start()]).split()) >= 2: digits, name = tail, name[:tail.start()]
    return name, int(re.search(r'\d+', digits.group(0)).group(0)) if digits else None

def km(a, b):
    dy = (a[0] - b[0]) * 110.57
    return math.hypot(dy, (a[1] - b[1]) * 111.32 * math.cos(math.radians((a[0] + b[0]) / 2)))

def middle(points):
    ordered = lambda i: sorted(p[i] for p in points)[len(points) // 2]
    return ordered(0), ordered(1)

def spread(points):
    """Distância, a partir do meio, que cobre 90% dos pontos."""
    c = middle(points)
    return sorted(km(c, p) for p in points)[int((len(points) - 1) * .9)]

# ------------------------------------------------------------------ endereços (IBGE)
def db():
    con = sqlite3.connect(DATA / 'enderecos.db', timeout=30)
    con.executescript('''create table if not exists cities(key text primary key, code text, name text);
        create table if not exists addresses(city text, street text, number integer, district text, lat real, lng real, weak integer);
        create index if not exists addresses_street on addresses(city, street);''')
    return con

def fetch(url, timeout=120):
    return urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'chegoou-mapas/1.0'}), timeout=timeout)

catalog, catalog_lock = {}, threading.Lock()      # cidade -> (código, endereço do zip)
def load_catalog():
    with catalog_lock:
        if catalog: return catalog
        links = lambda url: [html.unescape(h) for h in re.findall(r'href="([^"?]+)"', fetch(url).read().decode('utf-8', 'replace'))]
        found = {}
        for folder in links(IBGE_URL):
            if folder.rstrip('/').split('_')[-1] not in STATES or not re.match(r'\d\d_', folder): continue
            for name in links(IBGE_URL + folder):
                m = re.match(r'(\d{7})_(.+)\.zip$', urllib.parse.unquote(name))
                if m: found[plain(m[2])] = (m[1], urllib.parse.urljoin(IBGE_URL + folder, name))
        if not found: raise RuntimeError('lista de cidades do IBGE vazia')
        catalog.update(found)
        return catalog

def import_city(city):
    code, url = load_catalog()[city]
    log('Baixando endereços de', city)
    with zipfile.ZipFile(io.BytesIO(fetch(url, 300).read())) as z:
        raw = z.read(next(n for n in z.namelist() if n.lower().endswith('.csv')))
    try: text = raw.decode('utf-8-sig')
    except UnicodeDecodeError: text = raw.decode('latin-1')
    del raw
    rows = csv.DictReader(io.StringIO(text), delimiter=';')
    missing = {'NOM_SEGLOGR', 'NUM_ENDERECO', 'DSC_LOCALIDADE', 'LATITUDE', 'LONGITUDE', 'NV_GEO_COORD'} - set(rows.fieldnames or [])
    if missing: raise RuntimeError(f'colunas ausentes no arquivo do IBGE: {missing}')
    groups = {}                                   # um ponto por rua + número + bairro
    for r in rows:
        try: lat, lng = float(r['LATITUDE'].replace(',', '.')), float(r['LONGITUDE'].replace(',', '.'))
        except (ValueError, AttributeError): continue
        street = key(' '.join(filter(None, [r.get('NOM_TIPO_SEGLOGR'), r.get('NOM_TITULO_SEGLOGR'), r['NOM_SEGLOGR']])))
        number = int(r['NUM_ENDERECO']) if (r['NUM_ENDERECO'] or '').isdigit() else 0
        groups.setdefault((street, number, key(r['DSC_LOCALIDADE'])), (lat, lng, int((r['NV_GEO_COORD'] or '6') > '4')))
    if not groups: raise RuntimeError('arquivo do IBGE sem endereços')
    con = db()
    with con:
        con.execute('delete from addresses where city = ?', (city,))
        con.executemany('insert into addresses values (?,?,?,?,?,?,?)', ((city, s, n or None, d, *p) for (s, n, d), p in groups.items()))
        con.execute('insert or replace into cities values (?,?,?)', (city, code, city))
    con.close(); names.cache_clear()
    log(city, 'pronta:', len(groups), 'endereços')
    changed.set()

city_state, city_lock, city_worker = {}, threading.Lock(), threading.Semaphore(1)
def ensure_city(city):
    """'ready', 'loading', 'error' ou 'unknown'. Dispara o download na primeira vez."""
    con = db(); ready = con.execute('select 1 from cities where key = ?', (city,)).fetchone(); con.close()
    if ready: return 'ready'
    with city_lock:
        state, at = city_state.get(city, (None, 0))
        if state in ('loading', 'unknown') or (state == 'error' and time.time() - at < 300): return state
        if catalog and city not in catalog: return 'unknown'
        if len(city_state) > 500: return 'error'
        city_state[city] = ('loading', time.time())
    def work():
        with city_worker:
            try:
                if city not in load_catalog(): result = 'unknown'
                else: import_city(city); result = 'ready'
            except Exception as e: log('Falha ao carregar', city, repr(e)); result = 'error'
        with city_lock:
            if result == 'ready': city_state.pop(city, None)
            else: city_state[city] = (result, time.time())
    threading.Thread(target=work, daemon=True).start()
    return 'loading'

@lru_cache(maxsize=64)
def names(city, column):
    con = db(); out = [r[0] for r in con.execute(f'select distinct {column} from addresses where city = ? and {column} <> ""', (city,))]; con.close()
    return out

@lru_cache(maxsize=4096)
def similar(city, column, wanted, minimum):
    """Nome igual ou, com erro de digitação ou parte do nome, o mais parecido."""
    options = names(city, column)
    if wanted in options: return wanted
    words = set(wanted.split())
    if not words: return None
    digits = {w for w in words if w.isdigit()}    # Rua 12 nunca vira Rua 13
    best = (0, None)
    for option in options:
        other = set(option.split())
        if {w for w in other if w.isdigit()} != digits: continue
        score = difflib.SequenceMatcher(None, wanted, option).ratio()
        if len(words) > 1 and (words <= other or (len(other) > 1 and other <= words)): score = max(score, .9)
        best = max(best, (score, option), key=lambda x: x[0])
    if best[0] >= minimum: return best[1]
    # "Malhada" -> "Malhada do Meio", se só um bairro tiver esse nome
    if column == 'district' and len(words) == 1 and len(wanted) >= 5:
        partial = [o for o in options if wanted in o.split()]
        if len(partial) == 1: return partial[0]
    return None

def geocode(city, district, street, number):
    name, number = split_street(street, number)
    con = db()
    try:
        wanted_district = similar(city, 'district', key(district), .85) if key(district) else None
        center = None
        if wanted_district:
            points = con.execute('select lat, lng from addresses where city = ? and district = ?', (city, wanted_district)).fetchall()
            if spread(points) <= 3: center = middle(points)
        found = similar(city, 'street', key(name), .86) if key(name) else None
        if found:
            rows = con.execute('select number, district, lat, lng from addresses where city = ? and street = ? and weak = 0', (city, found)).fetchall()
            # O mesmo nome de rua se repete em vários bairros: só vale com o bairro certo ou se todas forem juntas
            near = [r for r in rows if wanted_district and r[1] == wanted_district] or [r for r in rows if center and km(center, r[2:]) <= 2]
            if not near and rows and not center and spread([r[2:] for r in rows]) <= 1: near = rows
            if near:
                numbered = [r for r in near if r[0]]
                exact = [r[2:] for r in numbered if r[0] == number]
                if number and exact and spread(exact) <= .3: return {'precision': 'numero', 'point': middle(exact), 'match': found}
                close = sorted(numbered, key=lambda r: abs(r[0] - number))[:1] if number else []
                if close and abs(close[0][0] - number) <= 100: return {'precision': 'rua', 'point': close[0][2:], 'match': found}
                points = [r[2:] for r in near]
                if spread(points) <= 1: return {'precision': 'rua', 'point': middle(points), 'match': found}
        if center: return {'precision': 'bairro', 'point': center, 'match': wanted_district}
        return None
    finally: con.close()

# ------------------------------------------------------------------ rotas (OSRM)
routing = {'state': 'starting'}
def osrm_bin(name):
    import osrm
    return str(Path(osrm.__file__).parent / 'bin' / name)

# Preparar o Nordeste inteiro passa de 8 GB de memória. Por isso: 1) guarda só as ruas dos estados atendidos;
# 2) prepara as rotas apenas em volta das cidades carregadas, e refaz sozinho quando entra cidade nova.
# Retângulo de cada estado (oeste, sul, leste, norte), com folga.
BOXES = {'PE': (-41.6, -9.8, -34.6, -7.0), 'PB': (-39.0, -8.5, -34.6, -5.8), 'AL': (-38.4, -10.7, -35.0, -8.6), 'SE': (-38.4, -11.8, -36.2, -9.3), 'RN': (-38.8, -7.2, -34.8, -4.6),
         'CE': (-41.6, -8.1, -37.0, -2.6), 'PI': (-46.2, -11.1, -40.2, -2.5), 'MA': (-49.0, -10.5, -41.6, -0.9), 'BA': (-46.8, -18.6, -37.2, -8.3)}
MARGIN = 0.2                                      # graus em volta da cidade, cerca de 22 km
changed = threading.Event()                       # entrou cidade nova

def crop(source, target, boxes):
    """Só as ruas dentro dos retângulos. Lê o arquivo aos poucos, com pouca memória."""
    import osmium
    inside, ways, nodes = osmium.IdTracker(), osmium.IdTracker(), osmium.IdTracker()
    for o in osmium.FileProcessor(str(source), osmium.osm.NODE | osmium.osm.WAY):
        if o.is_node():
            x, y = o.lon, o.lat
            if not boxes or any(w <= x <= e and s <= y <= n for w, s, e, n in boxes): inside.add_node(o.id)
        elif 'highway' in o.tags and inside.contains_any_references(o):
            ways.add_way(o.id); nodes.add_references(o)
    part = target.with_name('parcial-' + target.name); part.unlink(missing_ok=True)
    with osmium.SimpleWriter(str(part)) as out:
        for o in osmium.FileProcessor(str(source), osmium.osm.NODE).with_filter(nodes.id_filter()): out.add_node(o)
        for o in osmium.FileProcessor(str(source), osmium.osm.WAY).with_filter(ways.id_filter()): out.add_way(o)
    part.replace(target)

def region_file(folder):
    """Ruas dos estados atendidos. Baixa o mapa uma vez só."""
    key, region, origin = '|'.join([MAP_URL, *STATES]), folder / 'estados.osm.pbf', folder / 'estados.txt'
    if region.exists() and origin.exists() and origin.read_text() == key: return region
    source, downloaded = folder / ('mapa.osm.pbf' if MAP_URL.endswith('.pbf') else 'mapa.osm'), folder / 'origem'
    if not source.exists() or not downloaded.exists() or downloaded.read_text() != MAP_URL:
        routing['state'] = 'downloading'; log('Baixando o mapa')
        part = folder / 'parcial'
        with fetch(MAP_URL) as r, open(part, 'wb') as f:
            size = int(r.headers.get('Content-Length') or 0)
            while chunk := r.read(1 << 20): f.write(chunk)
        if size and part.stat().st_size != size: raise RuntimeError('download do mapa incompleto')
        part.replace(source); downloaded.write_text(MAP_URL)
    routing['state'] = 'preparing'; log('Separando as ruas de', ', '.join(STATES))
    crop(source, region, [BOXES[s] for s in STATES if s in BOXES])
    origin.write_text(key); source.unlink(missing_ok=True); downloaded.unlink(missing_ok=True)
    return region

def city_boxes():
    con = db()
    rows = con.execute('select city, min(lng), min(lat), max(lng), max(lat) from addresses group by city order by city').fetchall(); con.close()
    return [r[0] for r in rows], [(w - MARGIN, s - MARGIN, e + MARGIN, n + MARGIN) for _, w, s, e, n in rows]

def build(folder, cities, boxes):
    """Prepara em uma pasta nova; a atual continua atendendo até esta ficar pronta."""
    import osrm
    region = region_file(folder)
    new = folder / f'rotas-{int(time.time())}'; new.mkdir()
    cut, graph = new / 'recorte.osm.pbf', new / 'mapa.osrm'
    log('Recortando em volta de', ', '.join(cities)); crop(region, cut, boxes)
    log('Recorte com', round(cut.stat().st_size / 1e6, 1), 'MB')
    profile = Path(osrm.__file__).parent / 'share' / 'profiles' / 'car.lua'
    for command in (['osrm-extract', '-t', THREADS, '-p', str(profile), '--output', str(graph), str(cut)], ['osrm-partition', '-t', THREADS, str(graph)], ['osrm-customize', '-t', THREADS, str(graph)]):
        log('Preparando rotas:', command[0])
        subprocess.run([osrm_bin(command[0]), *command[1:]], check=True, stdout=subprocess.DEVNULL)
    cut.unlink()
    (folder / 'atual.json').write_text(json.dumps({'folder': new.name, 'cities': cities}))
    return new

def run_osrm():
    folder = DATA / 'osrm'; folder.mkdir(parents=True, exist_ok=True)
    current, tries = folder / 'atual.json', folder / 'tentativas.json'
    process = None
    def clean():                                  # sobras de versões e tentativas anteriores
        keep = json.loads(current.read_text())['folder'] if current.exists() else None
        for item in folder.iterdir():
            if item.is_dir() and item.name != keep: shutil.rmtree(item, ignore_errors=True)
            elif item.name.startswith('mapa.osrm') or item.name in ('pronto', 'tentativas'): item.unlink()
    def start():
        info = json.loads(current.read_text())
        routing.pop('error', None); routing.update(state='ready', cidades=info['cities']); log('Rotas prontas')
        return subprocess.Popen([osrm_bin('osrm-routed'), '--algorithm', 'mld', '-t', THREADS, '-i', '127.0.0.1', '-p', str(OSRM_PORT), '--max-table-size', '100', str(folder / info['folder'] / 'mapa.osrm')], stdout=subprocess.DEVNULL)
    clean()
    if current.exists(): process = start()
    while True:
        changed.clear()
        cities, boxes = city_boxes()
        if cities and (not current.exists() or json.loads(current.read_text())['cities'] != cities):
            key = '|'.join(['v3', *cities, *STATES])   # versão nova do serviço: zera as tentativas
            saved = json.loads(tries.read_text()) if tries.exists() else {}
            count = saved.get('count', 0) if saved.get('key') == key else 0
            if count < MAX_ATTEMPTS:
                tries.write_text(json.dumps({'key': key, 'count': count + 1}))
                try:
                    build(folder, cities, boxes); tries.unlink(missing_ok=True)
                    if process: process.terminate(); process.wait()
                    clean(); process = start()
                except Exception as e:
                    log('Falha ao preparar rotas:', e); routing['error'] = str(e)
                    if not process: routing['state'] = 'error'
            elif not process: routing.update(state='error', error=routing.get('error') or 'a preparação já falhou 2 vezes. Apague /data/osrm/tentativas.json para tentar de novo')
        elif not cities: routing['state'] = 'waiting_city'
        for _ in range(60):                       # confere o OSRM a cada 5 s e as cidades a cada 5 min ou quando entra uma nova
            if changed.wait(5): break
            if process and process.poll() is not None: log('OSRM parou, reiniciando'); process = start()

# ------------------------------------------------------------------ HTTP
hits, hits_lock = defaultdict(deque), threading.Lock()
def too_many(ip):
    now = time.time()
    with hits_lock:
        if len(hits) > 5000: hits.clear()
        q = hits[ip]
        while q and now - q[0] > 60: q.popleft()
        q.append(now)
        return len(q) > PER_MINUTE

COORD = r'-?\d{1,3}(?:\.\d+)?,-?\d{1,2}(?:\.\d+)?'
OSRM_PATH = re.compile(rf'/(?:route|table)/v1/driving/{COORD}(?:;{COORD}){{1,24}}')

class Handler(BaseHTTPRequestHandler):
    timeout = 30
    def log_message(self, *a): pass               # não registra endereços de clientes
    def reply(self, status, body):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8'); self.send_header('Content-Length', str(len(data)))
        self.send_header('Access-Control-Allow-Origin', '*'); self.send_header('Cache-Control', 'no-store')
        self.end_headers(); self.wfile.write(data)
    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == '/health':
            con = db(); cities = [r[0] for r in con.execute('select name from cities order by name')]; con.close()
            return self.reply(200, {'rotas': routing, 'cidades': cities, 'carregando': [c for c, (s, _) in list(city_state.items()) if s == 'loading']})
        ip = (self.headers.get('X-Forwarded-For') or self.client_address[0]).split(',')[-1].strip()
        if too_many(ip): return self.reply(429, {'status': 'limit'})
        try:
            if url.path == '/geocode':
                q = {k: v[0][:200] for k, v in urllib.parse.parse_qs(url.query).items()}
                city = plain(re.split(r'[-/,]', q.get('cidade', ''))[0])
                if not city: return self.reply(400, {'status': 'invalid'})
                state = ensure_city(city)
                if state != 'ready': return self.reply({'loading': 202, 'unknown': 404}.get(state, 503), {'status': state})
                r = geocode(city, q.get('bairro', ''), q.get('rua', ''), q.get('numero', ''))
                if not r: return self.reply(404, {'status': 'notfound'})
                return self.reply(200, {'status': 'ok', 'precision': r['precision'], 'lat': round(r['point'][0], 6), 'lng': round(r['point'][1], 6), 'match': r['match']})
            if OSRM_PATH.fullmatch(url.path):
                if routing['state'] != 'ready': return self.reply(503, {'status': routing['state']})
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{OSRM_PORT}{url.path}{'?' + url.query if url.query else ''}', timeout=15) as r: return self.reply(200, r.read())
                except urllib.error.HTTPError as e: return self.reply(e.code, e.read())
            return self.reply(404, {'status': 'notfound'})
        except BrokenPipeError: pass
        except Exception as e:
            log('Erro:', repr(e)); self.reply(500, {'status': 'error'})

if __name__ == '__main__':
    DATA.mkdir(parents=True, exist_ok=True); db().close()
    threading.Thread(target=run_osrm, daemon=True).start()
    for c in CITIES: ensure_city(plain(c))
    log('Chegoou Mapas na porta', os.environ.get('PORT', '8080'))
    ThreadingHTTPServer(('0.0.0.0', int(os.environ.get('PORT', '8080'))), Handler).serve_forever()
