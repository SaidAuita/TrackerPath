# TrackerPath NAS Agent для Synology Download Station (DSM 6 / DSM 7)

[English](README.md) | **Русский**

**TrackerPath NAS Agent** (`trackerpath_nas_agent.py`) — лёгкий HTTP-сервис без внешних зависимостей, который запускается прямо на вашем Synology NAS и добавляет две возможности, отсутствующие в стандартном API Download Station:

1. **Мгновенный пакетный перенос файлов по диску без потери раздачи** (включая старые задачи)
2. **Безопасное удаление файлов конкретного торрента** (не затрагивая соседние раздачи в общих папках)

Агент не требует сторонних библиотек Python — использует только встроенные в DSM `python3`, `psql` и `synopkg`.

---

## Содержание
- [Как это устроено внутри](#как-это-устроено-внутри)
- [Требования](#требования)
- [Пошаговая установка на Synology](#пошаговая-установка-на-synology)
- [Проверка работы и настройка в расширении](#проверка-работы-и-настройка-в-расширении)
- [Управление службой (статус, перезапуск, логи, удаление)](#управление-службой-статус-перезапуск-логи-удаление)
- [Частые проблемы и их решение](#частые-проблемы-и-их-решение)

---

## Как это устроено внутри

Встроенный в Synology Download Station движок `transmissiond` скомпилирован без HTTP RPC, а официальный API Download Station умеет менять папку только для *новых* добавляемых торрентов.

При перемещении существующих задач NAS-агент работает напрямую с хранилищем задач `/volume*/@download/<id>/`:

1. **Точное определение файлов из `<id>.torrent`:**
   - Агент читает точный список файлов конкретного торрента из `<id>.torrent`, а не угадывает по названию задачи.
   - Если в одной папке лежат несколько версий/раздач (например, две разные версии программы в одной папке), агент не переносит папку целиком, а забирает только файлы выбранной раздачи (мелкие общие `.nfo`/`.txt` ≤ 128 КБ аккуратно хардлинкает/копирует).
2. **Два режима задач Synology:**
   - **Задачи с хардлинками (`@download`):** данные физически лежат в `/volume*/@download/<id>/` и связаны хардлинком с общей папкой. Агент переносит видимую копию в нужную общую папку и обновляет PostgreSQL `download_queue` — **перезапуск Download Station вообще не требуется**.
   - **Прямые задачи (`direct`):** старые задачи, которые сидируются напрямую из общей папки. Агент **один раз на всю пачку** останавливает Download Station (`synopkg stop DownloadStation`), мгновенно переносит файлы внутри тома, патчит bencode-поле `destination` в `<id>.resume`, обновляет `download_queue` в PostgreSQL и запускает Download Station обратно.
3. **Запасной механизм из `@download` (v1.2.1+):**
   - Если файлы уже были вручную убраны из старой общей папки, но всё ещё раздаются из `/volume*/@download/<id>/`, агент автоматически создаст хардлинк в новую папку назначения и сохранит раздачу.

---

## Требования

1. **Synology NAS** под управлением **DSM 6** или **DSM 7.x** с установленным пакетом **Download Station**.
2. Включённый **SSH-доступ**:
   - **DSM → Панель управления → Терминал и SNMP → Включить службу SSH**.
3. Учётная запись администратора с правами `sudo`.
4. Для **мгновенного** перемещения без копирования исходная и целевая общие папки должны находиться **на одном томе** (например, `/volume1/video/...` и `/volume1/TORRENT_2/...` — физически это один RAID/том `/volume1`).

---

## Пошаговая установка на Synology

### Шаг 1. Передайте файлы на Synology

На вашем компьютере перейдите в папку `nas-agent`:

> **Важно:** На многих NAS Synology подсистема SFTP/SCP отключена по умолчанию (`subsystem request failed on channel 0`). Если `scp` работает — используйте Вариант А; если выдаёт ошибку — используйте **Вариант Б** (через `base64` по обычному SSH).

#### Вариант А: через `scp` (если SFTP включён в DSM)
```bash
scp trackerpath_nas_agent.py admin@192.168.1.50:/tmp/trackerpath_nas_agent.py
scp S99trackerpath_agent.sh admin@192.168.1.50:/tmp/S99trackerpath_agent.sh
```

#### Вариант Б: через `base64` (работает даже при выключенном SFTP)
PowerShell (Windows):
```powershell
$b64Agent = [Convert]::ToBase64String([IO.File]::ReadAllBytes("nas-agent\trackerpath_nas_agent.py"))
$b64Rc    = [Convert]::ToBase64String([IO.File]::ReadAllBytes("nas-agent\S99trackerpath_agent.sh"))
$b64Agent | ssh admin@192.168.1.50 "base64 -d > /tmp/trackerpath_nas_agent.py"
$b64Rc    | ssh admin@192.168.1.50 "base64 -d > /tmp/S99trackerpath_agent.sh"
```
Linux / macOS / Git Bash:
```bash
base64 -w0 nas-agent/trackerpath_nas_agent.py | ssh admin@192.168.1.50 "base64 -d > /tmp/trackerpath_nas_agent.py"
base64 -w0 nas-agent/S99trackerpath_agent.sh | ssh admin@192.168.1.50 "base64 -d > /tmp/S99trackerpath_agent.sh"
```

---

### Шаг 2. Установите скрипт и автозапуск по SSH

Подключитесь к NAS по SSH:
```bash
ssh admin@192.168.1.50
```

Выполните на NAS:
```bash
sudo mkdir -p /usr/local/bin /usr/local/etc/rc.d
sudo mv /tmp/trackerpath_nas_agent.py /usr/local/bin/trackerpath_nas_agent.py
sudo mv /tmp/S99trackerpath_agent.sh /usr/local/etc/rc.d/S99trackerpath_agent.sh

# Убираем возможные Windows-переносы строк CRLF
sudo sed -i 's/\r$//' /usr/local/bin/trackerpath_nas_agent.py /usr/local/etc/rc.d/S99trackerpath_agent.sh

sudo chmod 755 /usr/local/bin/trackerpath_nas_agent.py
sudo chmod 755 /usr/local/etc/rc.d/S99trackerpath_agent.sh
```

---

### Шаг 3. (Необязательно, но рекомендуется) Задайте токен безопасности

Чтобы запросы к агенту принимались только при наличии секретного заголовка `X-TrackerPath-Token`, откройте `/usr/local/etc/rc.d/S99trackerpath_agent.sh`:
```bash
sudo vi /usr/local/etc/rc.d/S99trackerpath_agent.sh
```
И укажите токен:
```sh
TOKEN="${TRACKERPATH_AGENT_TOKEN:-ваш_секретный_токен}"
```

---

### Шаг 4. Запустите агент

Служба `rc.d` запускается от имени `root` (это необходимо для доступа к `/volume*/@download` и базе `postgres`):

```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh start
```

Проверьте статус и лог:
```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh status
cat /var/log/trackerpath_agent.log
```
Должно появиться:
```
TrackerPath NAS Agent v1.2.1 listening on http://0.0.0.0:5099
```

> **Совет по автозапуску после обновлений DSM:**
> Скрипты в `/usr/local/etc/rc.d/*.sh` запускаются при загрузке DSM автоматически. На случай крупного обновления DSM можно дополнительно завести задачу в **DSM → Панель управления → Планировщик задач → Создать → Запланированная задача / Триггер (Загрузка)** от имени **root**:
> `/usr/local/etc/rc.d/S99trackerpath_agent.sh start`

---

### Шаг 5. Откройте порт 5099 в брандмауэре DSM (если включён)

Если у вас включён **Брандмауэр DSM** (**Панель управления → Безопасность → Брандмауэр**):
1. Нажмите **Редактировать правила → Создать**.
2. Порты: **Выбрать пользовательский → TCP `5099`**.
3. Исходный IP: **Подсеть** (например, ваша локальная сеть `192.168.1.0 / 255.255.255.0`).
4. Действие: **Разрешить**.

---

## Проверка работы и настройка в расширении

1. Откройте в браузере или через `curl`:
   ```bash
   curl http://192.168.1.50:5099/health
   ```
   Ожидаемый ответ:
   ```json
   {
     "ok": true,
     "agent": "trackerpath-synology-agent",
     "version": "1.2.1",
     "postgresOk": true,
     "downloadStationRunning": true,
     "volumes": ["/volume1"]
   }
   ```
   Поле `"postgresOk"` обязательно должно быть `true`.
2. Откройте в расширении **Настройки → Synology NAS**:
   - **URL NAS-агента:** `http://192.168.1.50:5099`
   - **Токен NAS-агента:** *(если задавали в Шаге 3, иначе пусто)*
3. Нажмите **Проверить соединение** — должно показаться:
   `Подключено (DS2 v...) • задач: ... • Агент v1.2.1: DB OK, тома: /volume1`

---

## Управление службой (статус, перезапуск, логи, удаление)

```bash
# Проверить статус
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh status

# Перезапустить агент
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh restart

# Остановить агент
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh stop

# Посмотреть лог
tail -n 50 /var/log/trackerpath_agent.log

# Перезапустить Download Station вручную
sudo /usr/syno/bin/synopkg restart DownloadStation
```

### Обновление агента
Замените файл `/usr/local/bin/trackerpath_nas_agent.py` на новую версию и выполните:
```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh restart
```

### Полное удаление агента
```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh stop
sudo rm -f /usr/local/etc/rc.d/S99trackerpath_agent.sh /usr/local/bin/trackerpath_nas_agent.py /var/log/trackerpath_agent.log
```

---

## Частые проблемы и их решение

### 1. `Нет связи с NAS-агентом (http://192.168.1.50:5099)`
- Проверьте, запущен ли агент: `sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh status`.
- Проверьте на самом NAS: `curl http://127.0.0.1:5099/health`. Если на NAS отвечает, а с компьютера нет — порт `5099` закрыт в **Брандмауэре DSM**.

### 2. `"postgresOk": false` в `/health`
- База Download Station (`download`) требует доступа от имени `root`. Убедитесь, что скрипт запущен через `sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh start`, а не от обычного пользователя.
- Проверьте путь к `psql` и доступность базы вручную по SSH:
  ```bash
  sudo /usr/bin/psql -U postgres -d download -c "SELECT count(*) FROM download_queue;"
  ```

### 3. `Invalid X-TrackerPath-Token` (HTTP 401)
- Токен в `/usr/local/etc/rc.d/S99trackerpath_agent.sh` не совпадает с полем **Токен NAS-агента** в настройках расширения. Сверьте значения и перезапустите агент.

### 4. `scp: subsystem request failed on channel 0`
- На NAS выключен SFTP. Используйте **Вариант Б** (`base64` через обычный `ssh`), либо включите SFTP в **Панель управления → Файловые службы → FTP / SFTP**.

### 5. `Shared folder directory not found` или ошибка регистра букв (`TORRENT_2` vs `torrent_2`)
- В Linux (в отличие от Windows/SMB) имена папок **регистрозависимые** (`TORRENT_2` ≠ `torrent_2`). Начиная с v1.2.0 агент автоматически сопоставляет корневую общую папку без учёта регистра. Убедитесь только, что сама общая папка существует и не зашифрована/отмонтирована.

### 6. Ошибка `None of [...] found in /volume1/...` при переносе старой раздачи
- Возникает, если файлы были ранее удалены или перенесены вручную из исходной папки через File Station / проводник.
- **Исправлено в v1.2.1:** если файлы ещё сохранились в системной папке `/volume*/@download/<id>/`, агент сам восстановит хардлинк в новую папку и перенесёт раздачу. Если файлы уже лежат в целевой папке — просто обновит базу и `.resume`. Если файлов больше нет нигде — удалите «битую» задачу из списка и добавьте `.torrent` заново с указанием актуальной папки.

### 7. Почему во время переноса старых торрентов перезапускается Download Station?
- У старых задач без хардлинков в `@download` путь хранения зашит в бинарном `.resume`-файле, который `transmissiond` держит в оперативной памяти и перезаписывает при остановке.
- Однократная остановка Download Station на время пакетного переноса гарантирует, что изменённый путь в `.resume` и PostgreSQL не затрётся, а после запуска все торренты сразу возвращаются в статус **Раздаётся** без повторной перепроверки хэша.

### 8. Несколько похожих торрентов в одной папке (напр. два репака в одной папке)
- Агент читает список файлов из `<id>.torrent` и переносит **только** файлы выбранного торрента, не трогая соседние файлы в той же папке.
