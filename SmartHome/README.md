# SmartHome Guardian

SmartHome Guardian monitors indoor temperature, humidity and PIR motion. Arming the system enables a latched buzzer and warning LED when the PIR reports movement. A PIR indicates motion only. It cannot identify a person or establish whether someone entered.

The HTML, CSS and JavaScript dashboard has five views, a responsive layout, two themes, rolling environmental charts and recent event history. The ESP32 serves the same dashboard from flash. The project uses no database, framework or hosted backend.

## Run the browser simulation

From the repository root:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory SmartHome/frontend
```

Open [the local dashboard](http://127.0.0.1:8000) in a browser on the same computer. **Settings** includes temperature and humidity sliders, motion controls, sensor and ESP32 disconnection switches, and a Telegram cooldown. **Security** and **Overview** both provide arm, disarm and reset controls. Chart samples update every three seconds and when a slider change is committed. Simulation data and events reset when the page reloads. The browser remembers the theme and selected data source.

To exercise the alarm, arm it, then simulate motion. Reset silences both outputs. A motion signal that is still high after reset cannot retrigger until it clears. Disarming also silences both outputs. If you arm while the PIR signal is already high, the alarm activates immediately. Simulated notifications appear as previews and never contact Telegram.

## Hardware and wiring

Use an ESP32 DevKit V1, DHT11, HC-SR501 PIR, active buzzer, red LED with a 330 Ω resistor, jumper wires and USB power. A normally closed magnetic door contact is optional. Make all connections with the board unpowered and connect every module ground to ESP32 GND.

| Component | ESP32 pin and wiring |
| --- | --- |
| DHT11 | DATA → **GPIO 4**. Use 3.3 V and GND. For a bare sensor, add a 4.7–10 kΩ pull-up from DATA to 3.3 V. Follow the markings for your module or the bare sensor datasheet. |
| HC-SR501 | OUT → **GPIO 27**. Connect module VCC to 5 V and GND to common ground. Use an HC-SR501 with 3.3 V OUT and verify the module markings before connecting. |
| Active buzzer | **GPIO 25** drives a low-side transistor or a logic-level MOSFET. Connect the buzzer positive lead to its rated supply, negative lead to the collector or drain, and emitter or source to GND. For an NPN transistor, use a 1 kΩ base resistor and a pull-down at the base. Add a flyback diode across a magnetic buzzer with its cathode on the positive supply. |
| Red warning LED | **GPIO 23** → 330 Ω resistor → LED anode. LED cathode → GND. |
| Optional door contact | Connect the dry contact between **GPIO 26** and GND. The ESP32 uses its internal pull-up. A closed contact reads low. Enable it with `ENABLE_DOOR_SENSOR`. Door changes are recorded in history. Motion drives the alarm. |

On a USB-powered DevKit, use the board’s labeled 5 V/VIN rail for the PIR if your board exposes USB 5 V there. Keep external power references common and keep 5 V off the ESP32 GPIO pins. A PIR has no digital connection-health signal. Firmware reports it available after a 60-second warm-up, and a low input alone cannot distinguish a disconnected PIR from a quiet area. DHT11 failures return unavailable readings. The door input cannot distinguish a broken wire from an open contact.

## Upload firmware with Arduino IDE

1. In Arduino IDE Preferences, add Espressif’s Boards Manager URL, `https://espressif.github.io/arduino-esp32/package_esp32_index.json`. Install **esp32 by Espressif Systems**. Select **DOIT ESP32 DEVKIT V1** and the board’s serial port.
2. In Library Manager install **DHT sensor library** by Adafruit and its dependency **Adafruit Unified Sensor**. WiFi, WebServer, WiFiClientSecure, HTTPClient and FreeRTOS come with the ESP32 board package.
3. Copy `firmware/SmartHome/config.example.h` to `firmware/SmartHome/config.h`. Enter a 2.4 GHz Wi-Fi network and password. The local configuration header is ignored by Git.
4. Open `firmware/SmartHome/SmartHome.ino`, verify and upload. After connecting, the serial monitor at 115200 baud displays the board’s IPv4 address.
5. Open that address over HTTP from a device on the same network. The ESP32-hosted dashboard defaults to connecting to that board. In **Settings**, select **ESP32 hardware** if the browser is using simulation.

For a board test without sensors, leave `FIRMWARE_SIMULATION` set to `true`. The ESP32 serves synthetic readings, and **Security** includes buttons to inject and clear motion. Both the physical output pins and Telegram sending remain disabled in this mode. To switch to live sensors, wire them, set `FIRMWARE_SIMULATION` to `false` and upload again.

For standalone development, open the local HTTP frontend, switch to **ESP32 hardware**, enter the board’s IPv4 address and click **Connect**. The allowed development origin defaults to `http://127.0.0.1:8000`. Update `DASHBOARD_DEV_ORIGIN` and reflash if your development address differs. Browser mixed-content restrictions can block a connection from an HTTPS page to the ESP32’s HTTP API. Open the dashboard on the ESP32 directly in that case.

Keep the ESP32 on a trusted LAN. The local API has no user accounts. The origin restriction and command header protect against ordinary cross-site browser requests and do not authenticate devices on the LAN. Avoid exposing port 80 to the internet.

When editing the frontend, regenerate the embedded assets before uploading:

```sh
python3 SmartHome/tools/embed_dashboard.py
```

## Telegram

1. Create a bot with **@BotFather**, then send the new bot a message from the intended Telegram chat.
2. Use the Telegram Bot API `getUpdates` with the token from a trusted machine to identify the chat’s `message.chat.id`. For a group, add the bot and send a command addressed to it before checking for the update. Keep the token out of browser URLs, screenshots and shell history. [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)
3. Fill in `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `config.h`. Paste the trusted root CA PEM for the current `api.telegram.org` certificate chain into `TELEGRAM_ROOT_CA`. Obtain the root from the issuing CA or an up-to-date trusted root store. The firmware requires certificate validation and synchronized time before sending.
4. Set `NOTIFICATION_COOLDOWN_SECONDS` to a value from 1 to 3600 and upload with firmware simulation disabled. The board needs outbound DNS, NTP and HTTPS access. Arm the board and trigger the PIR. Check the dashboard for the result and confirm receipt in Telegram.

Telegram requests run in a separate task. The local buzzer and LED can activate when Wi-Fi or Telegram is unavailable. One eligible motion event queues one request. The cooldown limits subsequent attempts, including after a delivery failure. The system does not retry expired motion notifications. History includes up to 32 events in memory and is cleared by a reboot. Before NTP synchronization, events show elapsed time since boot.

## Local API

All responses are JSON. Send `X-Guardian-Command: 1` for control requests.

| Method and path | Response or effect |
| --- | --- |
| `GET /api/status` | Live readings, availability, alarm and notification state. Missing readings are JSON `null`. |
| `GET /api/history` | Up to 32 events, newest first, with UTC timestamps when available. |
| `GET /api/health` | Health, simulation flag and uptime. |
| `POST /api/arm?armed=true` | Arms the alarm. Use `armed=false` to disarm. |
| `POST /api/reset` | Silences a latched alarm without changing armed state. |
| `POST /api/sim/motion?active=true` | Injects motion in firmware simulation. Use `active=false` to clear it. |

## Verification checklist

- In browser simulation, move both sliders and check the cards and charts.
- Simulate motion while disarmed, then repeat while armed. Check the warning, buzzer and LED indicators, notification preview and event history.
- Reset while motion is still high. Clear movement and trigger it again during the cooldown. The alarm should activate again and the preview should be suppressed.
- Disconnect and reconnect the simulated sensors and ESP32. Check unavailable readings and disabled remote alarm controls while offline. Switch to hardware mode and confirm that an unreachable board address displays a connection error.
- On a phone or narrow browser window, visit all five views and switch themes.
- On a board, check `/api/health`, test firmware simulation, then test real sensors, the buzzer and LED. Disconnect Wi-Fi while armed and trigger motion to verify the physical alarm still works. Restore Wi-Fi and verify dashboard reconnection and Telegram receipt.

### Automated browser checks

Start the local frontend as described above. With Node.js and Chromium installed, run these commands from the repository root:

```sh
npm ci --prefix SmartHome/tests
GUARDIAN_CHROMIUM=/usr/bin/chromium npm test --prefix SmartHome/tests
```

Set `GUARDIAN_CHROMIUM` to your Chromium executable and optionally set `GUARDIAN_URL` to a different local frontend URL. The checks cover simulation, a mocked ESP32 API, connection recovery, themes, and narrow-screen navigation.
