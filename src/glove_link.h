// ESP-NOW link between the gloves and the hub (the ESP32 on the laptop's USB, built with env:hub).
#pragma once
#include <Arduino.h>
#include <esp_mac.h>
#include <esp_wifi.h>

// Print this board's MAC (read from the chip, valid even before Wi-Fi starts) and radio channel
inline void printMacAndChannel(const char *who)
{
  uint8_t m[6];
  esp_read_mac(m, ESP_MAC_WIFI_STA);
  uint8_t ch = 0;
  wifi_second_chan_t second;
  esp_wifi_get_channel(&ch, &second);
  Serial.printf("%s MAC: %02X:%02X:%02X:%02X:%02X:%02X  channel %d\n", who, m[0], m[1], m[2], m[3], m[4], m[5], ch);
}

// MAC addresses (read with esptool read-mac):
//   hub          20:9B:A9:8A:31:58  (CH9102 USB board)
//   right glove  58:2A:BD:74:54:70  (CP210x USB board)
//   left glove   C4:DE:E2:41:B5:F0  (CP210x USB board)
static const uint8_t HUB_MAC[6] = {0x20, 0x9B, 0xA9, 0x8A, 0x31, 0x58};

// Everyone stays on this Wi-Fi channel so ESP-NOW packets reach each other
static const int LINK_CHANNEL = 1;

// Finger pins, in the order raw[] is sent (36 = VP, 39 = VN)
static const int LINK_PINS[5] = {32, 34, 35, 36, 39};

// One glove reading, about 20 times a second
struct __attribute__((packed)) GlovePacket
{
  char glove[6];    // "left" / "right"
  int16_t raw[5];   // ADC 0..4095 for LINK_PINS
  float acc[3];     // m/s^2
  float gyro[3];    // accumulated rotation, as in the glove's JSON
};

// Hub -> gloves: one byte 'r' = reset rotation
