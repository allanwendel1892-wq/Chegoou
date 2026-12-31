# Chegoou Mapas

Um serviço só, para todos os restaurantes: calcula rotas (OSRM, mapa do OpenStreetMap) e transforma endereço em posição no mapa (dados públicos do Censo 2022, IBGE). Sem chave e sem cota.

## Instalar no Easypanel

1. No projeto, **+ Service > App**. Nome: `mapas`.
2. **Source > GitHub**: este repositório e a branch. **Build path**: `/mapas`. **Build**: Dockerfile.
3. **Environment**:
   ```
   ESTADOS=PE
   CIDADES=Nome da Sua Cidade
   ```
4. **Mounts > Add Volume Mount**. Nome: `dados`. Mount path: `/data`. Sem isso, ele baixa tudo de novo a cada atualização.
5. **Resources**: limite de memória de 8192 MB. É uma trava para a preparação do mapa não prejudicar o Supabase e o n8n.
6. **Domains**: porta `8080`, com HTTPS.
7. **Deploy**, de preferência com o restaurante fechado.

Na primeira vez ele baixa o mapa do Nordeste (cerca de 430 MB) e prepara as rotas só em volta das cidades carregadas, para gastar pouca memória. Quando entra uma cidade nova, ele refaz sozinho, sem parar as rotas atuais.

## Conferir

Abra `https://SEU-DOMINIO/health`. Está pronto quando aparecer `"rotas": {"state": "ready"}` e a cidade na lista. Se aparecer `error`, a mensagem diz o motivo.

Teste um endereço: `https://SEU-DOMINIO/geocode?cidade=CIDADE&bairro=Centro&rua=NOME DA RUA&numero=100`

## Ligar no site

O endereço do serviço já está em `services/mapsService.ts`. Para trocar, crie a variável `VITE_MAPS_URL` na Vercel e publique de novo.

## Variáveis

| Nome | Padrão | Uso |
|---|---|---|
| `ESTADOS` | `PE` | Estados atendidos, separados por vírgula |
| `CIDADES` | vazio | Cidades para carregar já ao iniciar. As outras carregam no primeiro pedido |
| `MAP_URL` | Nordeste | Mapa de outra região, em download.geofabrik.de |
| `THREADS` | `2` | Processadores usados nas rotas |
| `LIMITE_POR_MINUTO` | `300` | Consultas por minuto de um mesmo endereço IP |

Dados: © colaboradores do OpenStreetMap; IBGE, CNEFE, Censo 2022.
