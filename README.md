# OTA Firmware

Servidor web para distribuir firmwares por grupos de dispositivos, identificados por Family ID e placa. O MAC continua identificando cada unidade no acesso OTA.

## Fluxo

1. O device chama `GET /api/firmware/:board/manifest.json?familyId=<id>&mac=<mac>&CURRENT_OTA_VERSION=<versao>`.
2. O servidor cadastra ou atualiza o MAC com a Family ID, a placa e, quando enviada, a versao OTA atual anunciadas.
3. Pela dashboard, associe o device a um grupo e publique um `.bin` e uma versao para esse grupo.
4. Enquanto o device nao estiver em um grupo com firmware, o manifesto responde `404`.
5. No proximo request, o device recebe `version` e `binaryUrl`.
6. O MiniCore compara com a versao local e baixa o binario se a versao for diferente.

## Setup local

Use um servidor MySQL 8 externo, com banco e usuario exclusivos. Configure
`DB_CLIENT=mysql2`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` e
`DB_PASSWORD` no `.env`. O Compose inicia apenas o app; DB_HOST precisa ser
alcancavel de dentro do container (127.0.0.1 e o proprio container).

```bash
cp .env-example .env
make install
make init-db
make start
```

Usuario padrao definido no seed:

```text
admin@ota.local
admin123456
```

Altere `DEFAULT_ADMIN_EMAIL` e `DEFAULT_ADMIN_PASSWORD` no `.env` antes de rodar `make init-db` se quiser outro login.

O seed cria o administrador somente se o email ainda nao existe; reiniciar
ou executar seeds novamente nao altera nome ou senha de contas existentes.

Instalacoes antigas com DATABASE_PATH e sem DB_CLIENT continuam em SQLite
durante a transicao. DB_CLIENT=mysql2 tem precedencia. Migrar os dados antes
de alterar o ambiente de producao, preservando o volume de firmwares binarios.

`npm test` usa SQLite isolado em memoria. Para testar MySQL, usar TEST_MYSQL=1
e DB_* apontando para banco vazio com prefixo verify_. O CI testa ambos antes
de publicar a imagem. Migrations antigas foram adaptadas para criar um banco
MySQL vazio; migrations ja registradas em SQLite nao sao reaplicadas.

## Endpoints MiniCore

```text
GET /api/firmware/esp32-devkit/manifest.json?familyId=esp32-devkit-01&mac=AA:BB:CC:DD:EE:FF&CURRENT_OTA_VERSION=1.0.0
GET /api/firmware/esp32-devkit/binary?mac=AA:BB:CC:DD:EE:FF
```

## Seguranca de login

Tres erros de login bloqueiam o IP por 6 horas.
