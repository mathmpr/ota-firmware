# OTA Firmware

Servidor web para distribuir firmwares por grupos de dispositivos, identificados por Family ID e placa. O MAC continua identificando cada unidade no acesso OTA.

## Fluxo

1. O device chama `GET /api/firmware/:board/manifest.json?familyId=<id>&mac=<mac>&CURRENT_OTA_VERSION=<versao>`.
2. O servidor cadastra ou atualiza o MAC com a Family ID, a placa e, quando enviada, a versao OTA atual anunciadas.
3. Pela dashboard, associe o device a um grupo e publique um `.bin` e uma versao para o grupo ou exclusivamente para um MAC desse grupo.
4. Enquanto o device nao estiver em um grupo com firmware, o manifesto responde `404`.
5. No proximo request, o device recebe `version` e `binaryUrl`.
6. O MiniCore compara com a versao local e baixa o binario se a versao for diferente.

## Publicacao seletiva por MAC

No formulario do grupo, escolha **Destino da publicacao**. A opcao geral atende
os MACs sem firmware exclusivo. A opcao **Somente MAC** publica apenas para a
unidade escolhida e preserva o firmware geral e as outras unidades do grupo.
O manifesto e o download do binario aplicam a mesma prioridade: exclusivo ativo
do device naquele grupo, seguido do firmware geral ativo.

O upload autenticado usa `POST /admin/groups/:id/firmware`, multipart com
`firmware`, `version` e `targetDeviceId` (ID interno do device no servidor OTA).
Omitir `targetDeviceId` ou envia-lo vazio preserva a publicacao geral legada.
IDs malformados, inexistentes ou pertencentes a outro grupo sao rejeitados.
O ID OTA nao e necessariamente o ID do dispositivo no aplicativo cliente.

Uma nova publicacao geral nao substitui exclusividades. Ao excluir um firmware
ativo, o ultimo firmware do mesmo escopo e reativado; se nao houver outra
versao exclusiva, o MAC volta ao firmware geral. A exclusividade so vale no
grupo da publicacao. Mover o device para outro grupo nao transporta seu firmware
exclusivo; remove-lo exclui os registros exclusivos, sem transforma-los em
firmwares gerais. Binaros cujo registro foi removido em cascata podem permanecer
no volume ate a remocao do grupo.

A migration `20261130000100_add_firmware_target_device.js` preserva os registros
existentes como gerais (`target_device_id = NULL`). Seu rollback remove os
registros exclusivos antes de retirar a coluna, para nunca distribui-los ao grupo.
Conclua o rollout de todas as instancias com suporte a destino antes de publicar
um exclusivo. A imagem anterior nao filtra `target_device_id`: para voltar a ela,
remova antes os exclusivos com a imagem nova ou execute o rollback da migration
com o codigo novo. Nunca mantenha exclusivos ativos ao servir pela imagem antiga.
Para publicar com seguranca, confira os MACs e versoes no grupo, selecione a
unidade, e depois confirme a versao anunciada pelo device e a permanencia dos
demais na versao anterior. HTTP 200 e upload aceito nao comprovam instalacao.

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
