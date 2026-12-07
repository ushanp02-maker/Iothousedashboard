#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <DHT.h>
#include <time.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include "config.h"
#include "dashboard.h"

constexpr uint8_t DHT_PIN = 4;
constexpr uint8_t PIR_PIN = 27;
constexpr uint8_t BUZZER_PIN = 25;
constexpr uint8_t LED_PIN = 23;
constexpr uint8_t DOOR_PIN = 26;
constexpr uint32_t DHT_INTERVAL_MS = 2500;
constexpr uint32_t PIR_WARMUP_MS = 60000;
constexpr uint32_t WIFI_RETRY_MS = 15000;
constexpr uint32_t COOLDOWN_MS = NOTIFICATION_COOLDOWN_SECONDS * 1000UL;
constexpr size_t EVENT_CAPACITY = 32;
static_assert(NOTIFICATION_COOLDOWN_SECONDS >= 1 && NOTIFICATION_COOLDOWN_SECONDS <= 3600,
              "Choose a notification cooldown of 1 to 3600 seconds.");

DHT dht(DHT_PIN, DHT11);
WebServer server(80);

struct Event {
  const char* message;
  bool alert;
  time_t timestamp;
  uint32_t uptimeSeconds;
};

struct TelegramJob {
  time_t timestamp;
  float temperature;
  float humidity;
};

enum class Delivery { Disabled, Ready, Preview, Pending, Sent, Cooldown, Offline, NoTime, NoTls, Failed, Busy };

// The loop owns alarm state. Only immutable jobs and delivery results cross tasks.
QueueHandle_t telegramJobs = nullptr;
QueueHandle_t telegramResults = nullptr;
Event history[EVENT_CAPACITY];
size_t nextEvent = 0;
size_t eventCount = 0;
uint32_t bootMs, lastDhtMs, lastWifiMs, lastNotificationMs;
bool notificationAttempted = false;
bool notificationPending = false;
bool networkOnline = false;
bool armed = false;
bool alarmActive = false;
bool motion = false;
bool motionHandled = false;
bool pirAvailable = false;
bool doorKnown = false;
bool doorOpen = false;
float temperature = NAN;
float humidity = NAN;
Delivery delivery = Delivery::Disabled;
String notificationPreview;

time_t synchronizedTime() {
  const time_t now = time(nullptr);
  return now >= 1700000000 ? now : 0;
}

String isoTime(time_t timestamp) {
  if (!timestamp) return "";
  struct tm utc;
  gmtime_r(&timestamp, &utc);
  char text[25];
  strftime(text, sizeof(text), "%Y-%m-%dT%H:%M:%SZ", &utc);
  return String(text);
}

void addEvent(const char* message, bool alert = false) {
  history[nextEvent] = {message, alert, synchronizedTime(), (millis() - bootMs) / 1000};
  nextEvent = (nextEvent + 1) % EVENT_CAPACITY;
  if (eventCount < EVENT_CAPACITY) ++eventCount;
}

String jsonString(const String& input) {
  String value = "\"";
  for (size_t i = 0; i < input.length(); ++i) {
    const char ch = input[i];
    switch (ch) {
      case '\\': value += "\\\\"; break;
      case '"': value += "\\\""; break;
      case '\n': value += "\\n"; break;
      case '\r': value += "\\r"; break;
      case '\t': value += "\\t"; break;
      default:
        if (static_cast<uint8_t>(ch) >= 32) value += ch;
    }
  }
  return value + "\"";
}

const char* jsonBool(bool value) { return value ? "true" : "false"; }
String jsonReading(float value) { return isfinite(value) ? String(value, 1) : String("null"); }

const char* deliveryLabel() {
  switch (delivery) {
    case Delivery::Disabled: return "Telegram not configured";
    case Delivery::Ready: return FIRMWARE_SIMULATION ? "Simulation: ready to preview" : "Ready";
    case Delivery::Preview: return "Simulation: preview only";
    case Delivery::Pending: return "Sending";
    case Delivery::Sent: return "Accepted by Telegram";
    case Delivery::Cooldown: return FIRMWARE_SIMULATION ? "Simulation: cooldown active" : "Cooldown active";
    case Delivery::Offline: return "Wi-Fi unavailable";
    case Delivery::NoTime: return "Waiting for synchronized time";
    case Delivery::NoTls: return "Telegram CA not configured";
    case Delivery::Failed: return "Telegram request failed";
    case Delivery::Busy: return "Telegram worker unavailable or busy";
  }
  return "Unknown";
}

String telegramMessage(const TelegramJob& job, bool simulated) {
  String message = "SmartHome Guardian security alert";
  if (simulated) message += " (simulation)";
  message += "\nUnexpected motion detected while armed.\nDetected: ";
  message += job.timestamp ? isoTime(job.timestamp) : String("Time unavailable");
  message += "\nTemperature: ";
  message += isfinite(job.temperature) ? String(job.temperature, 1) + " °C" : String("Unavailable");
  message += "\nHumidity: ";
  message += isfinite(job.humidity) ? String(job.humidity, 1) + "%" : String("Unavailable");
  return message + "\nAlarm: active";
}

Delivery sendTelegram(const TelegramJob& job) {
  if (WiFi.status() != WL_CONNECTED) return Delivery::Offline;
  if (!synchronizedTime()) return Delivery::NoTime;
  WiFiClientSecure client;
  client.setCACert(TELEGRAM_ROOT_CA);
  client.setHandshakeTimeout(5);
  HTTPClient http;
  http.setConnectTimeout(4000);
  http.setTimeout(4000);
  const String endpoint = String("https://api.telegram.org/bot") + TELEGRAM_BOT_TOKEN + "/sendMessage";
  if (!http.begin(client, endpoint)) return Delivery::Failed;
  http.addHeader("Content-Type", "application/json");
  const String body = String("{\"chat_id\":") + jsonString(TELEGRAM_CHAT_ID) +
                      ",\"text\":" + jsonString(telegramMessage(job, false)) + "}";
  const int code = http.POST(body);
  http.end();
  return code == HTTP_CODE_OK ? Delivery::Sent : Delivery::Failed;
}

void telegramWorker(void*) {
  TelegramJob job;
  for (;;) {
    if (xQueueReceive(telegramJobs, &job, portMAX_DELAY) == pdTRUE) {
      const Delivery result = sendTelegram(job);
      xQueueOverwrite(telegramResults, &result);
    }
  }
}

void notifyMotion(uint32_t now) {
  if (!FIRMWARE_SIMULATION) {
    if (!*TELEGRAM_BOT_TOKEN || !*TELEGRAM_CHAT_ID) { delivery = Delivery::Disabled; return; }
    if (!strstr(TELEGRAM_ROOT_CA, "-----BEGIN CERTIFICATE-----")) { delivery = Delivery::NoTls; return; }
    if (!networkOnline) { delivery = Delivery::Offline; return; }
    if (!synchronizedTime()) { delivery = Delivery::NoTime; return; }
  }
  if (notificationAttempted && now - lastNotificationMs < COOLDOWN_MS) {
    delivery = Delivery::Cooldown;
    addEvent(FIRMWARE_SIMULATION ? "Simulated Telegram notification suppressed by cooldown" :
                                  "Telegram notification suppressed by cooldown");
    return;
  }
  const TelegramJob job{ synchronizedTime(), temperature, humidity };
  if (FIRMWARE_SIMULATION) {
    notificationPreview = telegramMessage(job, true);
    delivery = Delivery::Preview;
    addEvent("Simulated Telegram preview created");
  } else {
    if (notificationPending || !telegramJobs || xQueueSend(telegramJobs, &job, 0) != pdTRUE) {
      delivery = Delivery::Busy;
      return;
    }
    notificationPending = true;
    delivery = Delivery::Pending;
  }
  notificationAttempted = true;
  lastNotificationMs = now;
}

void setAlarm(bool active) {
  alarmActive = active;
  digitalWrite(BUZZER_PIN, active && !FIRMWARE_SIMULATION ? HIGH : LOW);
  digitalWrite(LED_PIN, active && !FIRMWARE_SIMULATION ? HIGH : LOW);
}

void evaluateMotion(uint32_t now) {
  if (!pirAvailable || !motion || !armed) {
    motionHandled = false;
    return;
  }
  if (motionHandled) return;
  motionHandled = true;
  setAlarm(true);
  addEvent("Unexpected motion detected while armed", true);
  notifyMotion(now);
}

void readSensors(uint32_t now) {
  if (now - lastDhtMs >= DHT_INTERVAL_MS) {
    lastDhtMs = now;
    const bool available = isfinite(temperature) && isfinite(humidity);
    if (FIRMWARE_SIMULATION) {
      const float wave = sinf((now - bootMs) / 13000.0f);
      temperature = 24.6f + wave * 1.8f;
      humidity = 58.0f - wave * 4.0f;
    } else {
      temperature = dht.readTemperature();
      humidity = dht.readHumidity();
    }
    const bool valid = isfinite(temperature) && isfinite(humidity);
    if (!valid) temperature = humidity = NAN;
    if (valid != available) addEvent(valid ? "Environmental sensor available" : "Environmental sensor unavailable");
  }
  if (!pirAvailable && (FIRMWARE_SIMULATION || now - bootMs >= PIR_WARMUP_MS)) {
    pirAvailable = true;
    addEvent("PIR sensor ready");
  }
  if (pirAvailable) {
    const bool detected = FIRMWARE_SIMULATION ? motion : digitalRead(PIR_PIN) == HIGH;
    if (detected != motion) {
      if (!detected) addEvent("Motion cleared");
      else if (!armed) addEvent("Motion detected while disarmed");
    }
    motion = detected;
  }
  if (ENABLE_DOOR_SENSOR && !FIRMWARE_SIMULATION) {
    const bool open = digitalRead(DOOR_PIN) == HIGH;
    if (doorKnown && open != doorOpen) addEvent(open ? "Door sensor opened" : "Door sensor closed");
    doorKnown = true;
    doorOpen = open;
  }
  evaluateMotion(now);
}

String statusJson() {
  String json;
  json.reserve(768);
  json = "{\"connected\":true,\"simulated\":";
  json += jsonBool(FIRMWARE_SIMULATION);
  json += ",\"temperature\":" + jsonReading(temperature);
  json += ",\"humidity\":" + jsonReading(humidity);
  json += String(",\"dhtAvailable\":") + jsonBool(isfinite(temperature) && isfinite(humidity));
  json += String(",\"pirAvailable\":") + jsonBool(pirAvailable);
  json += String(",\"motion\":") + (pirAvailable ? jsonBool(motion) : "null");
  json += String(",\"doorAvailable\":") + jsonBool(doorKnown);
  json += String(",\"doorOpen\":") + (doorKnown ? jsonBool(doorOpen) : "null");
  json += String(",\"armed\":") + jsonBool(armed);
  json += String(",\"alarm\":") + jsonBool(alarmActive);
  json += String(",\"buzzer\":") + jsonBool(alarmActive);
  json += String(",\"led\":") + jsonBool(alarmActive);
  json += String(",\"cooldownSeconds\":") + NOTIFICATION_COOLDOWN_SECONDS;
  json += ",\"notification\":{\"status\":" + jsonString(deliveryLabel());
  json += ",\"message\":" + jsonString(notificationPreview) + "}}";
  return json;
}

String historyJson() {
  String json = "{\"events\":[";
  json.reserve(4600);
  for (size_t i = 0; i < eventCount; ++i) {
    const Event& event = history[(nextEvent + EVENT_CAPACITY - 1 - i) % EVENT_CAPACITY];
    if (i) json += ',';
    json += "{\"message\":" + jsonString(event.message);
    json += ",\"level\":" + jsonString(event.alert ? "alert" : "info");
    json += ",\"timestamp\":" + (event.timestamp ? jsonString(isoTime(event.timestamp)) : String("null"));
    json += String(",\"uptimeSeconds\":") + event.uptimeSeconds + '}';
  }
  return json + "]}";
}

bool allowRequest(bool control = false) {
  const String ip = WiFi.localIP().toString();
  const String host = server.hostHeader();
  const String origin = server.header("Origin");
  const bool sameOrigin = origin == "http://" + ip;
  const bool development = *DASHBOARD_DEV_ORIGIN && origin == DASHBOARD_DEV_ORIGIN;
  if ((host != ip && host != ip + ":80") || (origin.length() && !sameOrigin && !development)) {
    server.send(403, "application/json", "{\"error\":\"Request origin or host is not allowed\"}");
    return false;
  }
  if (development) {
    server.sendHeader("Access-Control-Allow-Origin", origin);
    server.sendHeader("Vary", "Origin");
  }
  server.sendHeader("Cache-Control", "no-store");
  if (control && server.header("X-Guardian-Command") != "1") {
    server.send(403, "application/json", "{\"error\":\"Missing control header\"}");
    return false;
  }
  return true;
}

void preflight() {
  if (!allowRequest()) return;
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type, X-Guardian-Command");
  if (server.header("Access-Control-Request-Private-Network") == "true") {
    server.sendHeader("Access-Control-Allow-Private-Network", "true");
  }
  server.send(204);
}

void configureServer() {
  const char* headers[] = {"Origin", "X-Guardian-Command", "Access-Control-Request-Private-Network"};
  server.collectHeaders(headers, sizeof(headers) / sizeof(headers[0]));
  server.on("/", HTTP_GET, [] {
    if (allowRequest()) server.send_P(200, "text/html; charset=utf-8", DASHBOARD_HTML);
  });
  server.on("/style.css", HTTP_GET, [] {
    if (allowRequest()) server.send_P(200, "text/css; charset=utf-8", DASHBOARD_CSS);
  });
  server.on("/script.js", HTTP_GET, [] {
    if (allowRequest()) server.send_P(200, "text/javascript; charset=utf-8", DASHBOARD_JS);
  });
  server.on("/api/status", HTTP_GET, [] {
    if (allowRequest()) server.send(200, "application/json", statusJson());
  });
  server.on("/api/history", HTTP_GET, [] {
    if (allowRequest()) server.send(200, "application/json", historyJson());
  });
  server.on("/api/health", HTTP_GET, [] {
    if (allowRequest()) {
      const String body = String("{\"ok\":true,\"simulated\":") + jsonBool(FIRMWARE_SIMULATION) +
                          ",\"uptimeSeconds\":" + (millis() - bootMs) / 1000 + '}';
      server.send(200, "application/json", body);
    }
  });
  server.on("/api/arm", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    const String requested = server.arg("armed");
    if (requested != "true" && requested != "false") {
      server.send(400, "application/json", "{\"error\":\"Specify armed=true or armed=false\"}");
      return;
    }
    const bool next = requested == "true";
    if (next != armed) {
      armed = next;
      addEvent(armed ? "Security system armed" : "Security system disarmed");
      if (!armed) setAlarm(false);
      evaluateMotion(millis());
    }
    server.send(200, "application/json", statusJson());
  });
  server.on("/api/reset", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    if (alarmActive) {
      setAlarm(false);
      addEvent("Alarm reset manually");
    }
    server.send(200, "application/json", statusJson());
  });
  const char* routes[] = {"/api/status", "/api/history", "/api/health", "/api/arm", "/api/reset", "/api/sim/motion"};
  for (const char* route : routes) server.on(route, HTTP_OPTIONS, preflight);
  server.on("/api/sim/motion", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    if (!FIRMWARE_SIMULATION) {
      server.send(404, "application/json", "{\"error\":\"Simulation disabled\"}");
      return;
    }
    const String requested = server.arg("active");
    if (requested != "true" && requested != "false") {
      server.send(400, "application/json", "{\"error\":\"Specify active=true or active=false\"}");
      return;
    }
    const bool next = requested == "true";
    if (motion != next) {
      if (!next) addEvent("Motion cleared");
      else if (!armed) addEvent("Motion detected while disarmed");
    }
    motion = next;
    evaluateMotion(millis());
    server.send(200, "application/json", statusJson());
  });
  server.onNotFound([] {
    if (allowRequest()) server.send(404, "application/json", "{\"error\":\"Not found\"}");
  });
}

void updateNetwork(uint32_t now) {
  const bool online = WiFi.status() == WL_CONNECTED;
  if (online != networkOnline) {
    networkOnline = online;
    if (online) {
      Serial.print("Dashboard IP: ");
      Serial.println(WiFi.localIP());
      addEvent("Wi-Fi connected");
      configTime(0, 0, "pool.ntp.org", "time.nist.gov");
      server.begin();
    } else {
      server.stop();
      addEvent("Wi-Fi disconnected");
    }
  }
  if (!online && now - lastWifiMs >= WIFI_RETRY_MS) {
    lastWifiMs = now;
    WiFi.reconnect();
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);
  setAlarm(false);
  if (!FIRMWARE_SIMULATION) {
    pinMode(PIR_PIN, INPUT_PULLDOWN);
    if (ENABLE_DOOR_SENSOR) pinMode(DOOR_PIN, INPUT_PULLUP);
    dht.begin();
  }
  bootMs = lastWifiMs = millis();
  lastDhtMs = bootMs - DHT_INTERVAL_MS;
  if (FIRMWARE_SIMULATION) {
    delivery = Delivery::Ready;
  } else if (*TELEGRAM_BOT_TOKEN && *TELEGRAM_CHAT_ID) {
    delivery = Delivery::Ready;
    telegramJobs = xQueueCreate(1, sizeof(TelegramJob));
    telegramResults = xQueueCreate(1, sizeof(Delivery));
    if (!telegramJobs || !telegramResults ||
        xTaskCreate(telegramWorker, "telegram", 8192, nullptr, 1, nullptr) != pdPASS) {
      if (telegramJobs) vQueueDelete(telegramJobs);
      if (telegramResults) vQueueDelete(telegramResults);
      telegramJobs = telegramResults = nullptr;
      delivery = Delivery::Busy;
    }
  }
  addEvent(FIRMWARE_SIMULATION ? "Firmware simulation started" : "Security monitor started");
  configureServer();
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void loop() {
  const uint32_t now = millis();
  readSensors(now);
  updateNetwork(now);
  if (networkOnline) server.handleClient();
  Delivery result;
  if (telegramResults && xQueueReceive(telegramResults, &result, 0) == pdTRUE) {
    notificationPending = false;
    delivery = result;
    addEvent(result == Delivery::Sent ? "Notification accepted by Telegram" : "Telegram notification failed");
  }
  yield();
}
