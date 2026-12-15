# OTA Firmware

Servidor web para distribuir firmwares por grupos de dispositivos, identificados por Family ID e placa. O MAC continua identificando cada unidade no acesso OTA.

## Fluxo

1. O device chama `GET /api/firmware/:board/manifest.json?familyId=<id>&mac=<mac>&CURRENT_OTA_VERSION=<versao>`.
2. O servidor cadastra ou atualiza o MAC com a Family ID, a placa e, quando enviada, a versao OTA atual anunciadas.
3. A cada consulta ao manifesto, o servidor associa o MAC ao grupo existente com a mesma Family ID e placa. A placa é normalizada em minúsculas. A família distingue maiúsculas de minúsculas, inclusive no MySQL.
4. Se o grupo ainda não existe, o MAC fica sem grupo e recebe HTTP 404 com `group_missing`. Crie o grupo na dashboard. A próxima consulta associa o MAC automaticamente. Se a combinação anunciada mudar, o vínculo anterior deixa de valer.
5. Se o grupo existe, mas não há versão disponível para a unidade, o manifesto retorna HTTP 404 com `release_missing`. A publicação continua sendo uma operação administrativa. Uma versão exclusiva para outro MAC nunca é usada como alternativa.
6. Com uma publicação elegível, o aparelho recebe `version` e `binaryUrl`. O MiniCore compara com a versão em execução. O servidor só confirma a versão anunciada na consulta seguinte.

## Versão compartilhada do EntryHub

No projeto EntryHub, execute `make firmware-release FIRMWARE=intelbras` ou `make firmware-release FIRMWARE=hikvision`. No painel autenticado, abra **Publicar uma versão do EntryHub para as três placas**. Selecione juntos o `release.json` e os três arquivos `.bin` produzidos em `firmware/build/releases/<produto>/<versão>/`. Confira o escopo antes de confirmar. O Bootstrap é entregue pelo instalador USB do EntryHub.

O formulário usa `POST /admin/entryhub/releases`, multipart com quatro partes `release` e `confirm=general`. O serviço verifica versão, nomes, pares de destino, identificador do chip, marcador, tamanho e SHA-256. Os destinos são ESP32 clássico, C3 e S3. Grupos ausentes são criados durante a publicação administrativa. Nenhum dispositivo cria grupos pela consulta ao manifesto.

Os três registros gerais são ativados em uma única transação. O serviço rejeita versões gerais repetidas em qualquer destino e remove os novos arquivos se falhar. As exclusividades têm prioridade e permanecem intactas. Os clientes legados sem versão exclusiva também recebem o novo firmware geral. Verifique os layouts instalados antes de confirmar. Use o envio por MAC para validação inicial. O histórico, a remoção e a recuperação de versões continuam separados por grupo.

## Download com verificação

Com `integrity=1`, o manifesto inclui o ID de publicação `release` como string, tamanho em bytes `size` e `sha256` hexadecimal. Esse perfil aceita imagens de até 1,5 MiB. A URL contém `release`. O servidor resolve novamente o firmware efetivo do MAC no download e responde HTTP 409 se o destino mudou. O cliente deve solicitar outro manifesto. O modo legado continua aceitando o download sem esse parâmetro.

Nas famílias de gateway Intelbras e Hikvision do EntryHub, o perfil com integridade exige o marcador `EH-GATEWAY-1|<familyId>|<board>|<version>|` embutido no aplicativo. Um binário legado no mesmo grupo gera HTTP 409 com `image_incompatible` antes da escrita na flash. Clientes sem `integrity=1` continuam recebendo o manifesto original.

A associação ao grupo apenas seleciona o destino de distribuição. Os dados de família, placa e MAC são declarados pelo cliente. Use TLS, confira o chip, os limites da partição e a identidade do aplicativo no dispositivo antes de ativar o binário. O serviço não concede acesso ao backend do produto.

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
