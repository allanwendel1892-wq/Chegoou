# Chegoou Mapas: rotas (OSRM) + busca de endereços (Censo 2022, IBGE). Instalação: mapas/README.md
FROM python:3.13-slim
# libexpat1: a osmium precisa dela e a imagem slim não traz
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 libstdc++6 zlib1g && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir osrm-bindings==26.10.0 osmium==4.4.0
# Falha já na montagem, e não no ar, se faltar alguma biblioteca
RUN python -c "import osmium, osrm, pathlib, subprocess; b = pathlib.Path(osrm.__file__).parent / 'bin'; [subprocess.run([b / n, '--version'], check=True) for n in ('osrm-extract', 'osrm-partition', 'osrm-customize', 'osrm-routed')]"
WORKDIR /app
COPY server.py .
ENV DATA_DIR=/data PORT=8080 PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "server.py"]
