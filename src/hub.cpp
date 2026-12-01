/*
 * ESP-NOW hub: the ESP32 that stays on the laptop's USB (pio run -e hub -t upload).
 * Receives both gloves' readings over ESP-NOW and prints each as one JSON line, the same format a
 * glove prints over USB, so usb_bridge.py and the web page work unchanged. An 'r' from the laptop
 * (Reset rotation button) is broadcast to the gloves.
 */
#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include "glove_link.h"

static const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
QueueHandle_t received; // the receive callback runs in the Wi-Fi task; print from loop() instead

// Link health, printed every 2 s: how many packets arrived, last sender and size
volatile uint32_t heard = 0;
volatile int lastLen = 0;
uint8_t lastFrom[6];

void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len)
{
  heard++;
  lastLen = len;
  memcpy(lastFrom, info->src_addr, 6);
  if (len == sizeof(GlovePacket))
    xQueueSend(received, data, 0); // full queue: drop this reading, the next one is 50 ms away
}

void setup()
{
  Serial.begin(115200);
  received = xQueueCreate(16, sizeof(GlovePacket));
  WiFi.mode(WIFI_STA);
  esp_wifi_set_channel(LINK_CHANNEL, WIFI_SECOND_CHAN_NONE);
  if (esp_now_init() != ESP_OK)
  {
    Serial.println("ESP-NOW: init failed");
    return;
  }
  esp_now_peer_info_t all = {};
  memcpy(all.peer_addr, BROADCAST, 6);
  esp_now_add_peer(&all);
  esp_now_register_recv_cb(onRecv);
  printMacAndChannel("Hub ready.");
}

void loop()
{
  GlovePacket p;
  while (xQueueReceive(received, &p, 0) == pdTRUE)
  {
    char name[7] = {0};
    memcpy(name, p.glove, 6);
    Serial.printf("{\"glove\":\"%s\",\"raw\":{\"%d\":%d,\"%d\":%d,\"%d\":%d,\"%d\":%d,\"%d\":%d},"
                  "\"accX\":\"%.2f\",\"accY\":\"%.2f\",\"accZ\":\"%.2f\","
                  "\"gyroX\":\"%.2f\",\"gyroY\":\"%.2f\",\"gyroZ\":\"%.2f\"}\n",
                  name,
                  LINK_PINS[0], p.raw[0], LINK_PINS[1], p.raw[1], LINK_PINS[2], p.raw[2],
                  LINK_PINS[3], p.raw[3], LINK_PINS[4], p.raw[4],
                  p.acc[0], p.acc[1], p.acc[2], p.gyro[0], p.gyro[1], p.gyro[2]);
  }
  static uint32_t lastReport = 0;
  if (millis() - lastReport > 2000)
  {
    lastReport = millis();
    uint8_t ch = 0;
    wifi_second_chan_t second;
    esp_wifi_get_channel(&ch, &second);
    if (heard)
      Serial.printf("hub: heard %lu packets in 2 s on channel %d, last from %02X:%02X:%02X:%02X:%02X:%02X (%d bytes, expected %d)\n",
                    (unsigned long)heard, ch, lastFrom[0], lastFrom[1], lastFrom[2], lastFrom[3], lastFrom[4], lastFrom[5],
                    lastLen, (int)sizeof(GlovePacket));
    else
      Serial.printf("hub: heard nothing in 2 s on channel %d\n", ch);
    heard = 0;
  }
  if (Serial.available() && Serial.read() == 'r')
  {
    const uint8_t reset = 'r';
    esp_now_send(BROADCAST, &reset, 1);
  }
  delay(2);
}
