FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends g++ binutils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
ENV PGO_HOST=0.0.0.0
EXPOSE 5000
CMD ["python", "app.py"]
