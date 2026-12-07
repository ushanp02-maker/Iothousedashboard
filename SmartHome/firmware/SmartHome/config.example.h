#pragma once

#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"

// Keep controls on a trusted, isolated local network.
#define DASHBOARD_DEV_ORIGIN "http://127.0.0.1:8000"
#define FIRMWARE_SIMULATION true
#define ENABLE_DOOR_SENSOR false
#define NOTIFICATION_COOLDOWN_SECONDS 60

// Empty bot token disables sending. Empty CA blocks verified HTTPS.
#define TELEGRAM_BOT_TOKEN ""
#define TELEGRAM_CHAT_ID ""
static const char TELEGRAM_ROOT_CA[] = R"PEM(
)PEM";
