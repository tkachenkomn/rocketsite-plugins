# RocketSite для Codex и Claude Code

Один набор workflows: `content-edit`, `site-settings-edit`, `site-build`, `site-check`, `site-publish`, `site-integrations`. Персональный вход использует учётную запись RocketSite и OAuth PKCE. Ключ администратора, локальная БД и весь репозиторий сотруднику не нужны.

## Установка и обновление из Git

Возьмите URL маркетплейса у администратора. Для приватного маркетплейса нужен доступ на чтение и настроенный вход в Git на этом компьютере. В командах `ROCKETSITE_MARKETPLACE_URL` содержит URL репозитория маркетплейса.

Установка в Codex

```sh
codex plugin marketplace add "$ROCKETSITE_MARKETPLACE_URL" && codex plugin add rocketsite@rocketsite-internal
```

Установка в Claude Code

```sh
claude plugin marketplace add "$ROCKETSITE_MARKETPLACE_URL" && claude plugin install rocketsite@rocketsite-internal
```

Откройте новый разговор. В Codex вызовите `$site-check`, в Claude Code — `/rocketsite:site-check`. Войдите в RocketSite при запросе. В Claude Code подключением можно управлять через `/mcp`.

Обновление в Codex

```sh
codex plugin marketplace upgrade rocketsite-internal
```

Обновление в Claude Code

```sh
claude plugin update rocketsite@rocketsite-internal
```

После обновления откройте новый разговор. Автообновление в Claude Code включается для RocketSite в разделе `/plugin` → Marketplaces. В Codex настройка `auto_update = true` в существующем разделе `[marketplaces.rocketsite-internal]` включает проверку обновлений при просмотре плагинов.

### Подготовка выпуска

Обязательный критерий приёмки плагина — каждую поддерживаемую сущность редактируют отдельно на изолированном стенде. Для каждой правки проверяют точный состав доступного выпуска, возможность довести его до публикации и результат у посетителя. Дополнительное сохранение страницы для появления правки в списке считается дефектом. Для операций без публикации проверяют их собственный конечный эффект и отсутствие посторонних изменений сайта. ТЗ и матрица проверок находятся в репозитории RocketSite в `docs/qa/rocketsite-plugin-entity-acceptance.md`.

Все команды выполняйте в корне RocketSite с установленными зависимостями. Нужны Docker, Ardia, `codex` и `claude`. Клиенты запускаются в пустых временных папках, личные входы и настройки не используются.

1. Пройдите матрицу. Команда соберёт сервисы и кандидат пакета, поднимет три стенда и запишет `report.json` и `summary.md` в `.tmp/plugin-acceptance/reports/<runId>/`.

```sh
node plugins/rocketsite/acceptance/run.mjs
```

2. Повторите один случай, если нужно разобрать отказ. Перечень случаев выводит `--list`, запуск через установленный клиент — `--client codex` или `--client claude`.

```sh
node plugins/rocketsite/acceptance/run.mjs --case bos.design.script
```

3. Проверьте готовый отчёт без повторных записей.

```sh
node plugins/rocketsite/acceptance/run.mjs --verify "$ROCKETSITE_ACCEPTANCE_REPORT"
```

4. Соберите файлы для отдельного Git-репозитория маркетплейса. Генератор требует новый выходной каталог и отчёт. Он откажет, если случай не пройден, отчёт старше 14 дней, изменились исходники, содержимое пакета или файлы доказательств.

```sh
./apps/cms/node_modules/.bin/tsx plugins/rocketsite/package.mjs \
  --marketplace --url https://rs.rocketlab.bz/mcp --out "$ROCKETSITE_MARKETPLACE_OUTPUT" \
  --report "$ROCKETSITE_ACCEPTANCE_REPORT"
```

Без `--marketplace` та же команда выпускает архивы для обоих клиентов. Кандидат для локальной проверки собирается без отчёта с флагом `--candidate`. В нём нет архивов, `delivery.json` содержит `candidate: true`.

Публикуйте содержимое выходного каталога в корень репозитория маркетплейса. Поднимайте `version` в `package.mjs` при изменениях, которые должны получить пользователи. Ветка маркетплейса должна содержать только готовый выпуск.

## Установка из архива

Администратор передаёт архив соответствующего клиента с настроенным HTTPS endpoint. Распакуйте его в постоянный локальный каталог. Корень marketplace — каталог `codex` или `claude` внутри архива.

Codex:

```sh
codex plugin marketplace add "$ROCKETSITE_MARKETPLACE_DIR"
codex plugin add rocketsite@rocketsite-internal
```

В новом разговоре вызовите `$content-edit`, `$site-settings-edit`, `$site-build`, `$site-check`, `$site-publish` или `$site-integrations`. Завершите персональный вход через предложенный клиентом OAuth-процесс. При ручном подключении того же endpoint используйте `codex mcp add rocketsite --url "$ROCKETSITE_MCP_URL"`, затем `codex mcp login rocketsite --oauth-client-registration dcr`.

Claude Code:

```sh
claude plugin marketplace add "$ROCKETSITE_MARKETPLACE_DIR"
claude plugin install rocketsite@rocketsite-internal
```

В новом разговоре: `/rocketsite:content-edit`, `/rocketsite:site-settings-edit`, `/rocketsite:site-build`, `/rocketsite:site-check`, `/rocketsite:site-publish`, `/rocketsite:site-integrations`. В `/mcp` завершите персональный вход. Для ручного подключения: `claude mcp add --transport http rocketsite "$ROCKETSITE_MCP_URL"`.

Обновление: получите новый архив, добавьте его marketplace штатной командой клиента, обновите установленный `rocketsite` и откройте новый разговор. Права меняет администратор в CMS; плагин их не расширяет. `identity_read` показывает текущую роль, `sites_find` — доступные сайты.

`site-build` собирает от одной до 50 страниц в черновики. Свой вид блока для одного сайта (вёрстка, стили, скрипт виджета) сотрудник агентства сохраняет как дизайн сайта: `site_design_save`, блок `site-section`; без согласований и выпуска, каждое сохранение — версия с откатом `site_design_restore`. Дизайн для общей библиотеки всех сайтов администратор предлагает через `block_design_propose` (PR, проверка, слияние и выпуск). Действующие возможности проверяйте через `tools/list`.

При переносе сайта выделяйте самостоятельные сущности, которые есть в исходнике, и подключайте их записи к страницам. Для проверки укажите ожидаемые коллекции в `site_check.collections`. Если на сайте нет такого контента, параметр можно опустить. Возможность использовать коллекции в собственном дизайне объявляется в `designs_find.buildInputSchemas.siteSectionCollectionSources`.

До сборки или правки определите [объём приёмки](skills/site-check/acceptance.md). [Инструменты сверки](skills/site-check/coverage.md) собирают структуру страницы в Ardia, строят план по главной и одному примеру каждого шаблона с нужными состояниями, переиспользуют снимки принятой версии при следующей правке, сравнивают новые снимки с закреплённым эталоном и находят пропуски в отчёте. Серверный `site_check`, результаты браузера и `inputs.acceptance` кандидата фиксируются отдельно.

Версия 0.5.0 подключает сайт к Яндекс Вебмастеру на аккаунте агентства: `webmaster_status` и `webmaster_connect`.

Версия 0.4.0 требует пройденную приёмку по сущностям перед выпуском. Инструкции уточняют продолжение подготовленных настроек, сверку списка изменений после правки и повторное согласование, если дизайн изменился после плана.

Версия 0.3.3 включает [обязательную проверку скорости первого экрана](skills/site-check/acceptance.md#скорость-первого-экрана) для действующих и новых сайтов. Инструмент замера в Ardia поставляется вместе с плагином.

Версия 0.3.2 требует подключить редакционные материалы к разделу «Блог» до импорта и сверить записи по ID и исходным URL при приёмке.

Версия 0.3.1 собирает границы CSS и видимость кнопок через [`observe.mjs discover`](skills/site-check/coverage.md#собрать-наблюдения). Проверка охватывает шапку и подвал, различает слои меню и диалогов, проверяет ширину колонок.

В версии 0.3.0 [проверка выпуска Studio](skills/site-check/coverage.md#проверка-выпуска-studio) связывает материал проверки со сборкой. Если сервер ещё не поддерживает задание выпуска, проведите локальную приёмку и укажите отсутствие серверного подтверждения.

Для изменения шаблона используйте [визуальную приёмку](skills/site-check/layout.md). Скрипт измеряет открытый предпросмотр в Ardia и находит внутреннее переполнение текста и колонки, которые оказались уже ожидаемого.

Отключение: `codex plugin remove rocketsite@rocketsite-internal` либо `claude plugin uninstall rocketsite@rocketsite-internal`. Для вручную подключённого сервера — `codex mcp logout rocketsite` и `codex mcp remove rocketsite`, либо `claude mcp remove rocketsite`. Локальное удаление подключения не удаляет сохранённые drafts. Для серверного отзыва разрешения используйте OAuth revocation endpoint, указанный discovery, или администратора CMS.

Диагностика: проверьте доступность HTTPS, OAuth discovery, актуальность версии `rocketsite-contract.json`, затем `identity_read`. `invalid_grant` требует нового входа; `revision_conflict` — свежих данных и нового плана; `storage_unavailable` — применения миграции CMS. Не меняйте idempotency key после неизвестного результата apply.

Сохранение page draft, приватный preview и публикация различаются. Публикация через плагин повторяет Studio: `publication_changes` → `publication_prepare` (страницы, удаления, записи коллекций, поля и шаблоны разделов, переадресации, общие блоки; настройки — отдельным выпуском `mode: settings`) → `publication_status` до `ready` → `publication_apply` → `live`. Создание, копирование и удаление страниц — `page_create`, `page_duplicate`, `page_trash`; дерево и меню шапки — `site_pages_tree`, `page_move`, `site_menu_update`; пересборка из опубликованного — `site_rebuild`; коллекции — `collection_*`; эксперименты — `experiment_*`; Метрика — `metrika_status`, `metrika_counter_connect` (по токену, уже сохранённому в CMS) и `metrika_goals_*`; Вебмастер — `webmaster_status` и `webmaster_connect` (на аккаунте агентства, подключённом в CMS); карантин, режим бот-заявок и отклонённые отправки — `lead_quarantine_*`, `lead_bot_mode_update`, `lead_attempt*` (без персональных данных в списках, заявка целиком — `lead_read`); блок-лист заявок — `lead_blocklist_read`, `lead_blocklist_update` (телефоны и cookie `rs_uid`, причина обязательна, квитанции — журнал); amoCRM — `crm_*`. Публикуют, удаляют страницы, управляют экспериментами, Метрикой и CRM администратор и менеджер сайта; блок-листом — те, кто видит заявки сайта, строками для всех сайтов — только администратор.

Закрыть сайт от индексации или открыть его: `site_indexing_update` (workflow `site-settings-edit`). Инструмент сохраняет настройку сайта и ставит пересборку в очередь; сайту, который выкладывается публикацией-кандидатом, затем нужна публикация настроек — квитанция называет этот шаг.

Опубликовать сохранённые настройки сайта, который выкладывается публикацией-кандидатом: `site_settings_publish` (то же, что «Опубликовать настройки» в CMS; страницы и записи коллекций не затрагиваются). Один `idempotencyKey` на три шага: план → подготовка кандидата (несколько минут) → применение готового кандидата; состояние читается через `site_settings_publish_status`. Страницы и записи такого сайта публикует workflow `site-publish`.

Через плагин недоступно намеренно: управление пользователями и правами, ввод токенов CRM, Метрики и аккаунта агентства в Яндексе (вводятся только в CMS), настройки Bitrix24 и правила обратной связи из CRM (их настраивает владелец в CMS), эксперименты со скриптами, AI-помощники CMS (клиент плагина сам языковая модель), настройка антибот-пилотов и разметка качества антибота, выпуски платформы и библиотека блоков агентства. Серверная проверка не заменяет визуальную приёмку.
