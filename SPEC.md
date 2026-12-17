# SPEC: `ctx-visor` — Local Context Firewall, Secret Shield & Token X-Ray for AI Agents

## 1. Огляд та ключова цінність

**One-liner:** Локальний фаєрвол контексту, детектор витоку секретів і візуальний профайлер токенів («Wireshark + Little Snitch для MCP») з першокласною підтримкою **OpenAI Codex**, **Claude Code**, **Cursor** та будь-яких MCP-серверів.

### Який гострий біль вирішує (і чим відрізняється від нативних налаштувань IDE)
1. **Прихований податок на контекст (Schema + Payload Token Bloat):** підключені MCP-сервери (GitHub, Supabase, Sentry, Atlassian, Postgres) непомітно відправляють десятки тисяч токенів JSON-схем (`tools/list`) **та** гігантські сирі відповіді (`tools/call`), спалюючи ліміти підписки й погіршуючи якість міркувань моделі. Нативні клієнти не показують, який саме тул чи виклик щойно спалив 35,000 токенів.
2. **Витік секретів у хмару до потрапляння в LLM:** агенти читають конфіги, логи, БД або змінні середовища й відправляють API-ключі, `.env`, JWT, DB URI чи приватні ключі прямо в хмарний контекст. Сам агент не може захистити себе від секрету, який він уже прочитав — фільтрація має стояти на локальному кордоні *до* агента.
3. **Єдиний центр керування поверх усіх агентів:** розробники одночасно користуються **OpenAI Codex CLI/App** (`TOML`), **Claude Code** (`JSON`) і **Cursor** (`JSON`). Замість ручного редагування трьох несумісних конфігів чи YAML-правил (як у консольних проксі), `ctx-visor` дає єдиний візуальний шар політик і тумблерів.
4. **Контроль небезпечних мутацій та зомбі-процесів `stdio`:** візуальне підтвердження ризикових викликів (`DROP`, `DELETE`, `rm -rf`, вихід за межі воркспейсу) та гарантоване прибирання завислих дочірніх процесів Node/Python після закриття IDE.

### Сценарій використання (Quickstart Flow)
1. Розробник запускає `npx ctx-visor init` → CLI автоматично знаходить локальні конфіги **OpenAI Codex (`~/.codex/config.toml`)**, **Claude Code**, **Cursor** та **Claude Desktop**, робить атомарний timestamped-бекап і безпечно огортає вибрані сервери локальним ультрашвидким проксі.
2. Відкривається темна веб-студія `http://127.0.0.1:4820` (дизайн-система `hex-wave-ai`), де одразу видно:
   * скільки тисяч токенів (`o200k_base`) «з'їдає» кожен MCP-сервер на схемах і відповідях;
   * тумблери інструментів, які **в 1 клік оновлюють список тулів у живій сесії агента без перезапуску IDE/CLI**;
   * живий DevTools-стрім JSON-RPC трафіку з підсвіченими та замаскованими секретами;
   * миттєвий `npx ctx-visor ui --demo` режим із реалістичним демо-трафіком (щоб будь-хто міг оцінити UI за 3 секунди навіть без налаштованих MCP-серверів).

---

## 2. Технічна архітектура та інженерні гарантії

```mermaid
flowchart LR
    Agent["Coding Agent (OpenAI Codex / Claude / Cursor)"] <-->|"JSON-RPC (stdio)"| Proxy["ctx-visor Fast Shim (<50ms)"]
    Proxy <-->|"Filtered JSON-RPC"| MCP["Target MCP Server"]
    Proxy <-->|"Local WS IPC + Policy Sync"| Hub["Local Daemon + node:sqlite (127.0.0.1:4820)"]
    Hub <-->|"WebSocket + REST"| UI["Web Studio (React 19 + Tailwind v4 + shadcn/ui)"]
```

### 6 критичних інженерних рішень (захист від протокольних пасток MCP)

1. **Старт проксі `<50 мс` без вкладеного `npx` (захист від таймаутів Codex CLI):**
   * В OpenAI Codex CLI дефолтний `startup_timeout_sec = 10`. Якби `init` записував у конфіг `npx -y ctx-visor wrap -- npx -y @server/...`, паралельний запуск 5 серверів блокував би кеш npm і падав по таймауту.
   * **Рішення:** `ctx-visor init` встановлює/резолвить прямий локальний shim у `~/.ctx-visor/bin/ctx-visor` (прямий виклик `node` на збірку CLI без мережевих перевірок npm). Сам процес `wrap` не має важких імпортів і стартує за `<50 мс`.

2. **Безгоночний автостарт демона + Fail-Open для телеметрії:**
   * Коли IDE запускає 5 MCP-серверів в одну мілісекунду, процеси `wrap` координують підняття `ctx-visor daemon` через атомарний lock-файл `~/.ctx-visor/daemon.lock`.
   * Якщо демон перезапускається або недоступний, `wrap` **ніколи не рве MCP-з'єднання агента**: він читає локальний кеш політик із `~/.ctx-visor/policies.json`, працює автономно (фільтрує тули й маскує секрети локально) та фоново перепідключається до демона з exponential backoff.

3. **Сувора чистота `stdio` та ізоляція `node:sqlite` (`Node.js >= 22.5.0`):**
   * У `stdio`-проксі потік `stdout` на 100% належить виключно JSON-RPC повідомленням (newline-delimited JSON). Будь-який сторонній лог ламає протокол.
   * Вбудований модуль `node:sqlite` (доступний з **Node `>= 22.5.0`**) та BPE-токенізатор імпортуються **виключно у процесі `daemon`** (який запускається з прапорцем `--no-warnings`, щоб `ExperimentalWarning: SQLite` ніколи не засмічував `stderr` агента). Нуль `node-gyp` чи C++ залежностей на macOS, Linux та Windows.

4. **Безпечний патч `TOML` (OpenAI Codex) та `JSON/JSONC` (Claude / Cursor):**
   * **OpenAI Codex:** використовує `~/.codex/config.toml` та проєктний `.codex/config.toml` (секції `[mcp_servers.<name>]`). Модуль `config-discovery` патчить `TOML` **зі збереженням коментарів і форматування**, коректно переносить `command`, `args`, `env` і захищає від повторного подвійного обгортання (idempotency marker).
   * **Claude Code / Claude Desktop / Cursor:** патчить `~/.claude.json`, `.mcp.json`, `~/.cursor/mcp.json`, `.cursor/mcp.json`, `claude_desktop_config.json` зі збереженням форматування та атомарним записом через temp-файл + `rename`.
   * Кожен `init` зберігає SHA-256 хеші та повні копії у `~/.ctx-visor/backups/<timestamp>/` для безвідмовного `ctx-visor restore`.

5. **Миттєве перемикання тулів у живій сесії (`notifications/tools/list_changed`):**
   * Більшість MCP-клієнтів запитують `tools/list` лише один раз при старті.
   * Під час `initialize` проксі примусово додає `capabilities.tools.listChanged: true` у відповідь агенту. Коли користувач вимикає тул у Web Studio, демон оновлює `policies.json` і шле команду активному `wrap`-процесу, який миттєво відправляє у `stdout` агента подію `{"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}`. Агент одразу перечитує відфільтрований `tools/list` прямо посеред чату! Додатково `wrap` блокує прямі виклики `tools/call` до вимкнених тулів.

6. **Таймаут-безпечний Human-in-the-Loop Approval Gate:**
   * Дефолтний таймер очікування рішення користувача — **35 секунд** (свідомо менше за клієнтський `tool_timeout_sec = 60` у Codex CLI, щоб клієнт не вбивав пайп по власному таймауту). Якщо клієнт передав `_meta.progressToken`, проксі надсилає `notifications/progress` під час очікування.
   * При натисканні `Block` або спливанні таймера (fail-closed) проксі повертає **валідний MCP tool result з `isError: true`** (`"[ctx-visor] Tool execution denied by user policy"`), а не помилку транспорту — завдяки цьому LLM коректно розуміє відмову користувача і не зациклюється на повторних спробах.

---

## 3. Контракт IPC та локального стореджу (`~/.ctx-visor/`)

* **Локальна директорія стану:** `~/.ctx-visor/`
  * `policies.json` — джерело правди для вимкнених тулів, правил `allow | ask | deny` та кастомних патернів секретів (читається і демоном, і напряму проксі при холодному старті).
  * `state.db` — база `node:sqlite` у WAL-режимі (таблиці: `sessions`, `servers`, `tools_catalog`, `rpc_events`, `redaction_hits`) з автоматичною ротацією старих подій (ring-buffer ліміт за замовчуванням 10,000 подій або 50 МБ).
  * `backups/<iso-timestamp>/` — бекапи конфігів агентів + `manifest.json`.
  * `daemon.lock` / `daemon.json` — PID, порт (`127.0.0.1:4820`) та випадковий локальний auth-токен сесії (захист WebSocket/REST API від CSRF/DNS-rebinding атак з чужих вкладок браузера!).
* **Токенізація (`token-profiler.ts`):**
  * Швидка оцінка на льоту в `wrap` (`Math.ceil(utf8Bytes / 3.8)`), а точний підрахунок за словником OpenAI **`o200k_base`** (через легкий чистий JS-пакет `gpt-tokenizer` без WASM) виконується асинхронно в `daemon` для кожного окремого тула в `tools/list` та кожного payload у `tools/call`.

---

## 4. Структура монорепозиторію

```text
ctx-visor/
├── AGENTS.md                   # Інструкції для OpenAI Codex та AI-контриб'юторів
├── packages/
│   ├── cli/                    # Пакет `ctx-visor` для npm (включає зібраний UI у dist/ui/)
│   │   ├── src/
│   │   │   ├── cli.ts          # Команди: init, restore, wrap, ui, status, doctor
│   │   │   ├── config-discovery/
│   │   │   │   ├── codex-toml.ts     # Патчер ~/.codex/config.toml та .codex/config.toml
│   │   │   │   ├── json-configs.ts   # Патчер Claude Code, Cursor, Claude Desktop
│   │   │   │   └── backup-manager.ts # Атомарні бекапи + SHA-256 верифікація
│   │   │   ├── proxy/
│   │   │   │   ├── stdio-proxy.ts    # JSON-RPC стрім-парсер, list_changed, fail-open IPC
│   │   │   │   └── zombie-reaper.ts  # Контроль дерева дочірніх PID при закритті пайпу
│   │   │   ├── engines/
│   │   │   │   ├── secret-redactor.ts # Маскування ключів у потоці (OpenAI, Anthropic, AWS, GitHub, JWT, DB URI, PEM, .env)
│   │   │   │   └── policy-gate.ts     # Оцінка ризику виклику (allow / ask / deny)
│   │   │   ├── daemon/
│   │   │   │   ├── server.ts          # Локальний HTTP + WS хаб (127.0.0.1:4820) з захистом від DNS rebinding
│   │   │   │   ├── storage-sqlite.ts  # node:sqlite у WAL-режимі + fallback ring-buffer
│   │   │   │   ├── token-profiler.ts  # Точний профайлер токенів (o200k_base) для схем і відповідей
│   │   │   │   └── demo-simulator.ts  # Генератор реалістичного трафіку для `npx ctx-visor ui --demo`
│   │   │   └── testing/
│   │   │       └── mock-mcp-server.ts # Тестовий «роздутий і дірявий» MCP-сервер для E2E тестів та демо-гіфок
│   │   └── test/               # Vitest: round-trip TOML/JSON, redaction, stdio framing, E2E proxy
│   └── ui/                     # Web Studio (React 19 + Vite + Tailwind v4 + shadcn/ui)
│       └── src/
│           ├── components/ui/  # Базовий dark-mode UI-кіт дизайн-системи hex-wave-ai
│           └── features/
│               ├── token-xray/     # Карта податку на контекст (Schema vs Payload) + живі тумблери тулів
│               ├── live-feed/      # DevTools-стрічка JSON-RPC з інспектором payload та бейджами секретів
│               ├── approval-gate/  # Модалка/черга Approve / Block із таймером зворотного відліку
│               └── process-health/ # Монітор активних MCP-процесів (PID, RAM, uptime, Kill button)
├── .github/workflows/ci.yml    # Перевірка збірки та тестів на macOS, Linux, Windows (Node 22 / 24 / 26)
├── LICENSE                     # MIT
├── SECURITY.md
├── CONTRIBUTING.md
├── ROADMAP.md
└── README.md
```

---

## 5. Архітектурні етапи реалізації `v0.1`

### Етап 1: Ядро проксі, Secret Shield та Демон
* Ініціалізація `pnpm` workspace, базових типів протоколу та збірки, щоб `packages/cli` пакував статику `packages/ui/dist` в єдиний npm-артефакт `ctx-visor`.
* `stdio-proxy.ts` + `zombie-reaper.ts` + `secret-redactor.ts` (маскування `[REDACTED:OPENAI_KEY]`, `[REDACTED:GITHUB_TOKEN]`, `[REDACTED:DB_URI]`, `[REDACTED:PRIVATE_KEY]`, `[REDACTED:JWT]` тощо до відправки агенту).
* `daemon` на `127.0.0.1:4820` із `node:sqlite`, `token-profiler.ts` (`o200k_base`) та `mock-mcp-server.ts` для автоматизованих E2E-тестів.

### Етап 2: Web Studio (`hex-wave-ai` Dark UI) + Live Tool Toggler
* Верстка чистого темного інтерфейсу на `React 19 + Tailwind v4 + shadcn/ui`.
* **Token X-Ray & Virtual Tool Toggler:** візуальна розбивка токенів по серверах і тулах (`Schema Tax` + `Call Payload Burn`) + тумблери з миттєвим пушем `notifications/tools/list_changed`.
* **Live JSON-RPC Stream & Secret Highlights:** таблиця трафіку в реальному часі з латентністю, фільтрами та підсвіткою замаскованих секретів.
* **Human-in-the-Loop Gate & Process Monitor:** черга підтвердження небезпечних дій із системним сповіщенням OS та керування живими PID.
* Режим `npx ctx-visor ui --demo` для миттєвого запуску інтерактивного прев'ю одним рядком.

### Етап 3: `init`, `restore`, `doctor`, `status`
* Автопошук і безпечний патч конфігів: **OpenAI Codex (`TOML`)**, **Claude Code (`JSON`)**, **Cursor (`JSON`)**, **Claude Desktop (`JSON`)**.
* Атомарний бекап і 100% чистий відкат через `npx ctx-visor restore`.
* Команди `npx ctx-visor status` (консольний дашборд зекономлених токенів і перехоплених секретів) та `npx ctx-visor doctor` (перевірка версії Node, стану демона та цілісності конфігів).

### Етап 4: Кросплатформне тестування та реліз `v0.1.0`
* Кросплатформний CI (macOS / Linux / Windows), E2E верифікація пакету та публікація `ctx-visor@0.1.0` у npm.

> [!TIP]
> **Межі `v0.1`:** без хмарних акаунтів, OAuth/SSO шлюзів, складного AST-парсингу SQL чи Docker/Kubernetes деплою. Усе працює строго локально (`127.0.0.1`), швидко, приватно й автономно.

---

## 6. План розвитку після `v0.1` (`ROADMAP.md`)

* **`v0.2`:** Підтримка віддалених Streamable HTTP / SSE MCP-серверів + експорт SARIF/JSON аудит-логів.
* **`v0.3`:** Schema Lockfile (`ctx-visor.lock`) — криптографічний захист від supply-chain атак та «rug-pull» підміни описів тулів при автооновленні пакетів через `npx -y`.
* **`v0.4`:** Smart Payload Compactor — автоматичне обрізання/стиснення гігантських HTML і логів у відповідях `tools/call` з локальним кешем пагінації для економії до 90% контексту.
