# Chegoou Mapas: rotas (OSRM) + busca de endereços (Censo 2022, IBGE). Instalação: mapas/README.md
FROM python:3.13-slim
RUN pip install --no-cache-dir osrm-bindings==26.10.0 osmium==4.4.0
WORKDIR /app
COPY server.py .
ENV DATA_DIR=/data PORT=8080 PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "server.py"]
