# OTA Firmware

Servidor web para distribuir firmwares por grupos identificados por Family ID e placa. O MAC identifica a unidade no serviço OTA. O EntryHub autentica o gateway por um contrato próprio. O portal de distribuição não recebe a chave da entidade nem a credencial da placa.

Para executar o servidor, veja [Setup local](#setup-local). Antes de publicar, diferencie o [envio para um MAC](#publicação-seletiva-por-mac) da [versão geral para três placas](#versão-compartilhada-do-entryhub).

## Fluxo

1. O dispositivo chama `GET /api/firmware/:board/manifest.json?familyId=<id>&mac=<mac>&CURRENT_OTA_VERSION=<versao>`.
2. O servidor cadastra ou atualiza o MAC com a Family ID, a placa e a versão OTA atual, quando informada.
3. A cada consulta ao manifesto, o servidor associa o MAC ao grupo existente com a mesma Family ID e placa. A placa é normalizada em minúsculas. A família distingue maiúsculas de minúsculas, inclusive no MySQL.
4. Se o grupo ainda não existe, o MAC fica sem grupo e recebe HTTP 404 com `group_missing`. Crie o grupo no painel. A próxima consulta associa o MAC automaticamente. Se a combinação anunciada mudar, o vínculo anterior deixa de valer.
5. Se o grupo existe, mas não há versão disponível para a unidade, o manifesto retorna HTTP 404 com `release_missing`. A publicação continua sendo uma operação administrativa. Uma versão exclusiva para outro MAC nunca é usada como alternativa.
6. Com uma publicação elegível, o aparelho recebe `version` e `binaryUrl`. O cliente compara a versão com a que está em execução. O [serviço de dispositivos](services/deviceService.js) registra a versão **informada pela unidade** a cada consulta que a contenha. Confirme a atualização pela consulta posterior ao reinício e pelo polling do produto.

O manifesto atualiza o inventário, inclusive o grupo e o horário de contato. Use apenas identificadores sintéticos em testes. Não simule a consulta de uma unidade real para verificar se a atualização foi instalada.

## Versão compartilhada do EntryHub

No projeto EntryHub, execute `make firmware-release FIRMWARE=intelbras` ou `make firmware-release FIRMWARE=hikvision`. No painel autenticado, abra **Publicar uma versão do EntryHub para as três placas**. Selecione juntos o `release.json` e os três arquivos `.bin` produzidos em `firmware/build/releases/<produto>/<versão>/`. Confira o escopo antes de confirmar. O Bootstrap é entregue pelo instalador USB do EntryHub.

O formulário usa `POST /admin/entryhub/releases`, multipart com quatro partes `release` e `confirm=general`. O [validador da publicação](services/entryHubRelease.js) verifica versão, nomes, pares de destino, identificador do chip, marcador, tamanho e SHA-256. Os destinos são ESP32 clássico, C3 e S3. Grupos ausentes são criados durante a publicação administrativa. Nenhum dispositivo cria grupos pela consulta ao manifesto.

Os três registros gerais são ativados em uma única transação. O serviço rejeita versões gerais repetidas em qualquer destino e remove os novos arquivos se falhar. As exclusividades têm prioridade e permanecem intactas. Os clientes legados sem versão exclusiva também recebem o novo firmware geral. Verifique os layouts instalados antes de confirmar. Use o envio por MAC para validação inicial. O histórico, a remoção e a recuperação de versões continuam separados por grupo.

**Limites dos arquivos.** A publicação conjunta aceita até 1.572.864 bytes (`0x180000`) por imagem. O [gerador do EntryHub](../entry-hub/tools/firmware/release.py) aplica um limite menor ao binário Intelbras C3, de 1.310.720 bytes (`0x140000`), devido a unidades antigas. O [envio individual](services/firmwareService.js) segue validação própria e não verifica o layout do ESP32. Confira o chip, a partição instalada e o hash antes de publicar. Uma imagem aceita pelo portal pode exceder a capacidade de uma unidade.

## Download com verificação

Com `integrity=1`, o [manifesto](controllers/firmwareController.js) inclui o ID de publicação `release` como string, tamanho em bytes `size` e `sha256` hexadecimal. Esse perfil aceita imagens de até 1,5 MiB. A URL contém `release`. O servidor resolve novamente o firmware efetivo do MAC no download e responde HTTP 409 se o destino mudou. O cliente deve solicitar outro manifesto. O modo legado continua aceitando o download sem esse parâmetro.

Nas famílias de gateway Intelbras e Hikvision do EntryHub, o perfil com integridade exige o marcador `EH-GATEWAY-1|<familyId>|<board>|<version>|` embutido no aplicativo. Um binário legado no mesmo grupo gera HTTP 409 com `image_incompatible` antes da escrita na flash. Clientes sem `integrity=1` continuam recebendo o manifesto original.

A associação ao grupo apenas seleciona o destino de distribuição. Os dados de família, placa e MAC são declarados pelo cliente. Use TLS, confira o chip, os limites da partição e a identidade do aplicativo no dispositivo antes de ativar o binário. O serviço não concede acesso ao backend do produto.

<a id="publicacao-seletiva-por-mac"></a>

## Publicação seletiva por MAC

No [formulário do grupo](views/admin/group.ejs), confira o campo **Destino da publicação**. A opção **Somente** seguida do MAC preserva o firmware geral e as versões de outras unidades. A opção geral atende os MACs sem versão exclusiva. O manifesto e o download usam a mesma [prioridade](services/firmwareService.js). Primeiro vale a versão exclusiva ativa naquele grupo. Na ausência dela, vale a geral ativa.

O [upload autenticado](routes/web.js) usa `POST /admin/groups/:id/firmware` com `firmware`, `version` e `targetDeviceId` em multipart. Para uma unidade específica, informe o ID interno do dispositivo no servidor OTA. Esse ID pode diferir do ID no EntryHub. **Omitir o campo ou enviá-lo vazio publica para o grupo inteiro**, preservadas as exclusividades ativas. IDs inválidos, inexistentes ou de outro grupo são recusados.

Ao excluir uma versão ativa, o serviço reativa a última do mesmo escopo. Se não houver outra versão exclusiva, o MAC volta à versão geral do grupo. Mudar o dispositivo de grupo não transfere a exclusividade. Removê-lo exclui seus registros exclusivos. Arquivos removidos em cascata podem permanecer no volume até a remoção do grupo.

A [migração de destinos](db/migrations/20261130000100_add_firmware_target_device.js) preserva registros existentes como gerais (`target_device_id = NULL`). Antes de publicar uma versão exclusiva, confirme que todas as instâncias entendem o destino. Versões anteriores do servidor ignoram esse campo. Uma reversão da migração exclui os registros exclusivos antes de remover a coluna. Avalie o impacto e preserve uma cópia antes de qualquer reversão.

Depois da publicação, confira o MAC e a versão anunciada pela unidade e verifique se as demais conservaram suas versões. HTTP 200 indica aceite da requisição. A instalação depende do retorno de cada unidade.

## Setup local

Use um banco MySQL 8 externo, vazio e exclusivo para desenvolvimento. O [Compose](docker-compose.yml) inicia apenas o serviço `server`. O endereço MySQL precisa ser alcançável de dentro do container. Ali, `127.0.0.1` aponta para o próprio container.

1. Se ainda não houver `.env`, copie o modelo com `cp .env-example .env`.
2. Defina `DB_CLIENT=mysql2`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` e `DB_PASSWORD`. Configure valores privados e exclusivos para `SESSION_SECRET`, `DEFAULT_ADMIN_EMAIL` e `DEFAULT_ADMIN_PASSWORD` antes da primeira inicialização. Mantenha esses valores fora de capturas, logs e commits.
3. Na raiz, execute `make up`. O [Makefile](Makefile) chama Docker Compose e o [processo de inicialização](docker-entrypoint.sh) executa as migrações e o seed antes do servidor. Confira `make logs` e a [saúde local](http://localhost:3000/api/health). Ajuste a porta se tiver definido `PORT`. Para encerrar, use `make down`.

O [seed](db/seeds/initial_user.js) cria uma conta somente quando o e-mail ainda não existe. Reiniciar com o mesmo e-mail e outra senha no ambiente preserva a senha da conta existente.

Para executar diretamente com Node 24 ou superior, mantenha o banco local e as variáveis configuradas. Os [scripts npm](package.json) são `npm ci`, `npm run init-db` e `npm start`. O [Knex](knexfile.js) mantém compatibilidade com instalações antigas que usam `DATABASE_PATH` sem `DB_CLIENT`. O Compose fixa `mysql2`. Ao migrar uma instalação, preserve também o volume de binários.

### Testes

Com as dependências instaladas, `npm test` usa SQLite em memória por padrão. O [teste de banco](test/database.test.js) com `TEST_MYSQL=1` exige as variáveis `DB_*` de um banco separado, vazio e com nome iniciado por `verify_`. A [integração contínua](.github/workflows/build-image.yml) testa os dois bancos antes de publicar a imagem.

## Endpoints MiniCore

```text
GET /api/firmware/esp32-devkit/manifest.json?familyId=esp32-devkit-01&mac=AA:BB:CC:DD:EE:FF&CURRENT_OTA_VERSION=1.0.0
GET /api/firmware/esp32-devkit/binary?mac=AA:BB:CC:DD:EE:FF
```

<a id="seguranca-de-login"></a>

## Segurança de login

Três erros de login bloqueiam o IP por seis horas. Veja o [controle de tentativas](controllers/webController.js).
