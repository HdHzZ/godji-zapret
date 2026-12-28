# Сторонние компоненты

Godji Zapret использует отдельные приложения с сохранением их лицензий:

- [Flowseal/zapret-discord-youtube](https://github.com/Flowseal/zapret-discord-youtube). Пакет 2.0.0 использует [zapret2 от bol-van](https://github.com/bol-van/zapret2); ранее использовался [zapret](https://github.com/bol-van/zapret). Исходники и сведения о сторонних компонентах доступны в исходных репозиториях.
- [Flowseal/tg-ws-proxy v1.11.1](https://github.com/Flowseal/tg-ws-proxy/tree/v1.11.1), MIT. Копия исходников и лицензия: `vendor/tg-ws-proxy`.
- Electron, Node.js и зависимости npm/Python сохраняют собственные лицензии. Electron включает `LICENSE.electron.txt` и `LICENSES.chromium.html` в сборке.
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), Apache-2.0. Используется в локальном мосте CLI/MCP.
- Знак и логотип из [брендбука GODJI](https://godji-brandbook-live.ilyasikmakroy.chatgpt.site/#files). Шрифты Oswald и Montserrat поставляются по SIL Open Font License. Тексты лицензий приложены в `src/renderer/brand`.

Исходники движка Telegram не изменены; `godji_launcher.py` — адаптер запуска для Godji. Исполняемые файлы и пользовательские настройки не хранятся в Git.
