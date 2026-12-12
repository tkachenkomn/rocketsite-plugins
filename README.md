# RocketSite для Codex и Claude Code

Маркетплейс скачивает актуальный выпуск из GitHub. Для установки нужна актуальная версия Codex CLI или Claude Code и `git`. После установки для доступа к сайтам войдите в RocketSite.

## Codex

Установка

```sh
codex plugin marketplace add https://github.com/tkachenkomn/rocketsite-plugins.git && codex plugin add rocketsite@rocketsite-internal
```

Обновление

```sh
codex plugin marketplace upgrade rocketsite-internal
```

Чтобы Codex проверял обновления при просмотре плагинов, добавьте `auto_update = true` в существующий раздел `[marketplaces.rocketsite-internal]` файла `~/.codex/config.toml`.

## Claude Code

Установка

```sh
claude plugin marketplace add https://github.com/tkachenkomn/rocketsite-plugins.git && claude plugin install rocketsite@rocketsite-internal
```

Обновление

```sh
claude plugin update rocketsite@rocketsite-internal
```

Автообновление включается для `rocketsite-internal` в разделе `/plugin` → Marketplaces.

## Первый вход

Откройте новый разговор. В Codex вызовите `$site-check`, в Claude Code — `/rocketsite:site-check`. Войдите в RocketSite, когда клиент предложит подключение. В Claude Code подключением можно управлять через `/mcp`. Состав доступных сайтов определяется ролью в RocketSite.

После обновления откройте новый разговор.
