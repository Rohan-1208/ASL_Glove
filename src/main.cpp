/*
 * Smart Sign Language Translator Glove
 * Authors: Bhavjot Gill & Arvind Dhaliwal
 * Date: 01/12/2025
 *
 * This device utilizes five flex sensors and an MPU-6050 for accelerometer and gyroscope readings.
 * The collected data is processed through a K-Nearest Neighbors (KNN) machine learning model
 * to accurately predict and translate sign language gestures in real-time.
 */

#include <Arduino.h>
#include <cmath>
#include <algorithm>
#include <array>
#include <iostream>
#include <fstream>
#include <vector>
#include <LittleFS.h>
#include <WiFi.h>
#include <ESPmDNS.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include "glove_link.h"
#include "soc/rtc_cntl_reg.h"
#include <FS.h>
#include <ESPAsyncWebServer.h>
#include <AsyncTCP.h>
#include <Arduino_JSON.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include "LittleFS.h"
#include <map>
#include <unordered_map>

// Timer variables
unsigned long lastTime = 0;
unsigned long lastTimeTemperature = 0;
unsigned long lastTimeAcc = 0;
unsigned long gyroDelay = 50;
unsigned long temperatureDelay = 1000;
unsigned long accelerometerDelay = 200;
unsigned long delay1 = 10;
int counter = 0;

// Set variables for feature scaling
const float FLEX_MIN = 0.0;
const float FLEX_MAX = 1.5;
const float GYRO_MIN = -250.0;
const float GYRO_MAX = 250.0;
const float ACCEL_MIN = -16.0;
const float ACCEL_MAX = 16.0;

// Create a sensor object for MPU6050
Adafruit_MPU6050 mpu;
sensors_event_t a, g, temp;
float gyroX, gyroY, gyroZ;
float accX, accY, accZ;
float temperature;
using namespace std;
// Gyroscope sensor deviation
float gyroXerror = 0.17;
float gyroYerror = 0.03;
float gyroZerror = 0.01;

// Connect to your Wi-Fi network using id and password
const char *ssid = "YOUR_WIFI_NAME";
const char *password = "YOUR_WIFI_PASSWORD";

// Create an instance of the web server
AsyncWebServer server(80);
AsyncEventSource events("/events");
JSONVar readings;

// Initialize pins and variables for flexor sensors
const int flexorpin = 34;  // pinky
const int flexorpin2 = 36; // ring   (VP)
const int flexorpin3 = 39; // middle (VN)
const int flexorpin4 = 32; // index
const int flexorpin5 = 35; // thumb
float flexorval = 0.0;
float flexorval2 = 0.0;
float flexorval3 = 0.0;
float flexorval4 = 0.0;
float flexorval5 = 0.0;

// Init MPU6050
bool hasMPU = false;
const uint8_t MPU_ADDR = 0x68;

void writeMPU(uint8_t reg, uint8_t value)
{
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(value);
  Wire.endTransmission();
}

// Talk to the MPU6050 registers directly: clone chips (and MPU6500/9250) report a different
// WHO_AM_I and get rejected by Adafruit's begin(), but use the same registers.
void initMPU()
{
  Wire.begin();
  // Retry: after a reset the sensor can miss the first few transactions
  for (int tries = 0; tries < 10 && !hasMPU; tries++)
  {
    delay(100);
    Wire.beginTransmission(MPU_ADDR);
    hasMPU = Wire.endTransmission() == 0; // same check as an I2C scan
  }
  if (!hasMPU)
  {
    Serial.println("No MPU6050 at 0x68 (SDA=21, SCL=22). Continuing without motion data.");
    return;
  }
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x75); // WHO_AM_I: 0x68 = genuine MPU6050, other values = clone/MPU6500
  Wire.endTransmission();
  Wire.requestFrom(MPU_ADDR, (uint8_t)1);
  Serial.printf("MPU found, WHO_AM_I=0x%02X\n", Wire.read());
  writeMPU(0x6B, 0x00); // wake up
  writeMPU(0x1B, 0x08); // gyro +-500 deg/s
  writeMPU(0x1C, 0x00); // accel +-2 g
  writeMPU(0x1A, 0x00); // no low-pass filter (same as Adafruit's 260 Hz default)
}

// Fill a/g the way Adafruit's getEvent() does: m/s^2 and rad/s
void readMPU()
{
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B);
  if (Wire.endTransmission() != 0 || Wire.requestFrom(MPU_ADDR, (uint8_t)14) != 14)
    return;
  int16_t raw[7];
  for (int i = 0; i < 7; i++)
  {
    uint8_t high = Wire.read(); // separate statements: the read order matters
    raw[i] = (high << 8) | Wire.read();
  }
  const float G = 9.80665f / 16384.0f, DEG = (PI / 180.0f) / 65.5f;
  a.acceleration.x = raw[0] * G;
  a.acceleration.y = raw[1] * G;
  a.acceleration.z = raw[2] * G;
  g.gyro.x = raw[4] * DEG;
  g.gyro.y = raw[5] * DEG;
  g.gyro.z = raw[6] * DEG;
}

// Struct to store sensor values and label of the data
struct DataCSV_ML
{
  float Avals[132];
  std::string label;
};
// Struct to store all trained values from csv file
DataCSV_ML Y_Traind[50];
const int Y_Traind_RowSize = 50;
const char *filename = "/SensorData.csv";

// mode 0-> Training mode (Train the KNN model)
// mode 1-> Running mode (Sign language translation)
// mode 3-> Free play mode (Threejs hand free play)
int mode = 0;
// Initialize k for KNN model
int k = 4;

// Create a queue to track each value every 250ms(delay)from the sensors and hold it for QUEUE_SIZE spots
//(ex. with a delay of 250 and queue size of 12 we can store values up to 3 seconds )
#define QUEUE_SIZE 12
class Queue
{
private:
  float queue[QUEUE_SIZE];
  int front;
  int rear;
  int count;
  float Cvalue;

public:
  Queue()
  {
    front = 0;
    rear = -1;
    count = 0;
    Cvalue = 0.0;
  }

  // Enqueue an element at the rear
  bool enqueue(float value)
  {
    if (count >= QUEUE_SIZE)
    {
      Serial.println("Queue Overflow");
      return false;
    }
    rear = (rear + 1) % QUEUE_SIZE;
    queue[rear] = value;
    count++;
    return true;
  }

  // Dequeue an element from the front
  float dequeue()
  {
    if (count <= 0)
    {
      Serial.println("Queue Underflow");
      return -1.0; // Return -1.0 if the queue is empty
    }
    float value = queue[front];
    front = (front + 1) % QUEUE_SIZE;
    count--;
    return value;
  }

  // Peek at the front element without removing it
  float peek()
  {
    if (count <= 0)
    {
      Serial.println("Queue is Empty");
      return -1.0;
    }
    return queue[front];
  }

  // Check if the queue is empty
  bool isEmpty()
  {
    return count == 0;
  }

  // Check if the queue is full
  bool isFull()
  {
    return count == QUEUE_SIZE;
  }

  // Get the average of the queue elements
  float getCval()
  {
    if (count == 0)
    {
      Serial.println("Queue is Empty");
      return 0.0;
    }

    Cvalue = 0.0;
    for (int i = 0; i < count; i++)
    {
      int index = (front + i) % QUEUE_SIZE;
      Cvalue += queue[index];
    }
    Cvalue /= count;
    Serial.print(Cvalue);
    Serial.print(",");
    return Cvalue;
  }

  // Get the value at the ith spot in the queue
  float getAt(int i)
  {
    if (i < 0 || i >= count)
    {
      Serial.println("Index out of range");
      return -1.0; // Error code for invalid index
    }
    int index = (front + i) % QUEUE_SIZE;
    return queue[index];
  }
  int getCount()
  {
    return count;
  }
};
// Initilize all queues for all sensors values
Queue myQueueFlex1;
Queue myQueueFlex2;
Queue myQueueFlex3;
Queue myQueueFlex4;
Queue myQueueFlex5;
Queue myQueueGyrox;
Queue myQueueGyroy;
Queue myQueueGyroz;
Queue myQueueAccelx;
Queue myQueueAccely;
Queue myQueueAccelz;
// Normalize function for KNN model
float normalize(float value, float min, float max, float target_min, float target_max)
{
  // Perform linear scaling normalization also known as min-max normalization
  return (value - min) / (max - min) * (target_max - target_min) + target_min;
}

// Load the trained data from the csv file
void loadDataset()
{
  File file = LittleFS.open(filename, "r");

  if (!file)
  {
    Serial.println("Failed to open file for reading");
    return;
  }

  int row = 0;
  while (file.available() && row < Y_Traind_RowSize)
  {
    String line = file.readStringUntil('\n');
    line.trim();

    int col = 0;
    char *token = strtok(const_cast<char *>(line.c_str()), ",");
    while (token != nullptr && col < 133) // 132 data columns + 1 label column
    {
      if (col < 132)
      {
        Y_Traind[row].Avals[col] = atof(token); // Store float data
      }
      else
      {
        Y_Traind[row].label = std::string(token); // Store label
      }
      token = strtok(nullptr, ",");
      col++;
    }
    row++;
  }
  file.close();
}

void resetQueues()
{
  // Dequeue all elements from each queue
  while (!myQueueFlex1.isEmpty())
    myQueueFlex1.dequeue();
  while (!myQueueFlex2.isEmpty())
    myQueueFlex2.dequeue();
  while (!myQueueFlex3.isEmpty())
    myQueueFlex3.dequeue();
  while (!myQueueFlex4.isEmpty())
    myQueueFlex4.dequeue();
  while (!myQueueFlex5.isEmpty())
    myQueueFlex5.dequeue();
  while (!myQueueGyrox.isEmpty())
    myQueueGyrox.dequeue();
  while (!myQueueGyroy.isEmpty())
    myQueueGyroy.dequeue();
  while (!myQueueGyroz.isEmpty())
    myQueueGyroz.dequeue();
  while (!myQueueAccelx.isEmpty())
    myQueueAccelx.dequeue();
  while (!myQueueAccely.isEmpty())
    myQueueAccely.dequeue();
  while (!myQueueAccelz.isEmpty())
    myQueueAccelz.dequeue();
  // Reset each queue to fill with zeros
  for (int i = 0; i < QUEUE_SIZE; i++)
  {
    myQueueFlex1.enqueue(0);
    myQueueFlex2.enqueue(0);
    myQueueFlex3.enqueue(0);
    myQueueFlex4.enqueue(0);
    myQueueFlex5.enqueue(0);
    myQueueGyrox.enqueue(0);
    myQueueGyroy.enqueue(0);
    myQueueGyroz.enqueue(0);
    myQueueAccelx.enqueue(0);
    myQueueAccely.enqueue(0);
    myQueueAccelz.enqueue(0);
  }
}

// ---- ESP-NOW: send every reading to the hub ESP32 on the laptop (see glove_link.h) ----
// USE_WIFI = true joins the network in ssid/password for the glove's own web page instead; ESP-NOW
// then follows the router's channel, so the hub would have to match it.
const bool USE_WIFI = false;
// USE_ESPNOW = false: readings go over the USB cable only (usb_bridge.py), and the radio stays off,
// which also avoids its current spikes browning out the glove.
const bool USE_ESPNOW = false;
volatile bool resetRequested = false;
GlovePacket packet;

void onLinkRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len)
{
  if (len == 1 && data[0] == 'r') // hub relays the page's Reset rotation button
    resetRequested = true;
}

void initLink()
{
  if (!USE_WIFI)
    esp_wifi_set_channel(LINK_CHANNEL, WIFI_SECOND_CHAN_NONE);
  if (esp_now_init() != ESP_OK)
  {
    Serial.println("ESP-NOW: init failed");
    return;
  }
  esp_now_peer_info_t hub = {};
  memcpy(hub.peer_addr, HUB_MAC, 6);
  hub.channel = 0; // current channel
  esp_now_add_peer(&hub);
  esp_now_register_recv_cb(onLinkRecv);
  strncpy(packet.glove, GLOVE_NAME, sizeof(packet.glove));
  Serial.println("ESP-NOW: sending to hub 20:9B:A9:8A:31:58");
  printMacAndChannel(GLOVE_NAME " glove");
}

void setup()
{
  // The radio's start-up current spike browns out the glove's supply ("Brownout detector was
  // triggered", endless resets). Don't reset on those short dips; a flat battery still needs charging.
  // ponytail: hardware fix is a 470-1000 uF capacitor across 3V3/GND and a stronger supply.
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);
  delay(1000);
  Serial.begin(115200);

  WiFi.mode(WIFI_STA);
  WiFi.setTxPower(WIFI_POWER_8_5dBm); // hub is a few metres away: low power, smaller current spikes
  // Wi-Fi is optional: readings stream over ESP-NOW and USB, so give up after 10 s
  if (USE_WIFI)
    WiFi.begin(ssid, password);
  for (int i = 0; USE_WIFI && i < 10 && WiFi.status() != WL_CONNECTED; i++)
  {
    delay(1000);
    Serial.println("Connecting to WiFi...");
  }
  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.println("Connected to WiFi");
    Serial.println("IP Address: " + WiFi.localIP().toString());
    // Reachable as http://right.local / http://left.local (set per env in platformio.ini)
    if (MDNS.begin(GLOVE_NAME))
      Serial.println("mDNS: http://" GLOVE_NAME ".local");
  }
  else if (USE_ESPNOW)
    Serial.println("No WiFi: streaming over ESP-NOW and USB");
  else
    Serial.println("No WiFi: streaming over USB");
  if (USE_ESPNOW)
    initLink();
  else if (!USE_WIFI)
    esp_wifi_stop(); // radio off; the network stack stays up for the web server code
  initMPU();
  // Initialize LittleFS
  if (!LittleFS.begin(true))
  { // true will format if LittleFS is not initialized
    Serial.println("LittleFgiled");
    return;
  }

  // Serve the HTML, CSS, and JS files from LittleFS
  server.on("/", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/index.html", "text/html"); });

  server.on("/style.css", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/style.css", "text/css"); });

  server.on("/main.js", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/main.js", "application/javascript"); });
  server.on("/model.js", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/model.js", "application/javascript"); });
  server.on("/model.json", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/model.json", "application/json"); });
  server.on("/hand.glb", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/hand.glb", "model/gltf-binary"); });

  server.on("/3.jpg", HTTP_GET, [](AsyncWebServerRequest *request)
            { request->send(LittleFS, "/3.jpg", "image/jpeg"); });
  server.on("/reset", HTTP_GET, [](AsyncWebServerRequest *request)
            {
                gyroX=0;
                gyroY=0;
                gyroZ=0;
    request->send(200, "text/plain", "OK"); });
  server.on("/predict", HTTP_GET, [](AsyncWebServerRequest *request)
            {
              Serial.println("working");
              mode=1;
              counter=0;
              gyroDelay = 250;
              loadDataset();
              resetQueues();
    request->send(200, "text/plain", "OK"); });
  events.onConnect([](AsyncEventSourceClient *client)
                   {
    if(client->lastId()){
      Serial.printf("Client reconnected! Last message ID that it got is: %u\n", client->lastId());
    }
    // send event with message "hello!", id current millis
    // and set reconnect delay to 1 second
    client->send("hello!", NULL, millis(), 10000); });
  server.addHandler(&events);
  // Let the page served by one glove read /events and call /predict on the other glove
  DefaultHeaders::Instance().addHeader("Access-Control-Allow-Origin", "*");
  // Start the server
  server.begin();

  if (mode == 1)
  {
    loadDataset();
  }
  resetQueues();
}

// KNN function to predict out of sign language
void GetKNN(int k, DataCSV_ML newData)
{
  // Makes pairs if distance, index and label
  std::vector<std::pair<float, std::pair<int, std::string>>> distances;

  // Loop through trained data and calculate euclidean distance
  for (int i = 0; i < Y_Traind_RowSize; i++)
  {
    float distance = 0;
    for (int j = 0; j < 132; j++)
    {
      float diff = newData.Avals[j] - Y_Traind[i].Avals[j];
      distance += diff * diff;
    }
    distances.push_back(std::make_pair(distance, std::make_pair(i, Y_Traind[i].label)));
  }

  std::partial_sort(
      distances.begin(),     // Start of the range to be sorted
      distances.begin() + k, // End of the range to partially sort (first `k` elements)
      distances.end(),       // End of the input range
      [](const std::pair<float, std::pair<int, std::string>> &a,
         const std::pair<float, std::pair<int, std::string>> &b)
      { return a.first < b.first; } // Custom comparison function (sort by the `first` element)
  );

  // Store the K nearest neighbours
  std::vector<std::string> labels(k);
  for (int i = 0; i < k; i++)
  {
    labels[i] = distances[i].second.second;
  }

  // Find the most common label
  std::string mostCommonLabel = labels[0];
  int maxCount = 1;
  for (int i = 0; i < k; i++)
  {
    int count = 1;
    for (int j = i + 1; j < k; j++)
    {
      if (labels[i] == labels[j])
      {
        count++;
      }
    }
    if (count > maxCount)
    {
      maxCount = count;
      mostCommonLabel = labels[i];
    }
  }

  // Ensure a confidence of atleast 80%
  float confidence = static_cast<float>(maxCount) / k;

  if (confidence >= 0.8)
  {
    Serial.print("Predicted label: ");
    Serial.println(mostCommonLabel.c_str());
    Serial.print("Confidence: ");
    Serial.print(confidence * 100);
    Serial.println("%");

    Serial.println("Top labels with shortest distances:");
    for (int i = 0; i < k; i++)
    {
      Serial.print(i + 1);
      Serial.print(". Index: ");
      Serial.print(distances[i].second.first);
      Serial.print(", Label: ");
      Serial.print(distances[i].second.second.c_str());
      Serial.print(" (Distance: ");
      Serial.print(distances[i].first);
      Serial.println(")");
    }

    if (mostCommonLabel != " At rest")
    {
      JSONVar predic;
      predic["pred"] = mostCommonLabel.c_str();
      String prediction = JSON.stringify(predic);
      // Send Events to the Web Server with the Sensor Readings
      events.send(prediction.c_str(), "prediction", millis());
      mode = 0;
      gyroDelay = 50;
      resetQueues();
      counter = 0;
      delay(1000);
    }
  }
}

// Average several ADC reads: one read of these flex sensors wobbles by about +-20 steps
const int ADC_SAMPLES = 16;
int readAvg(int pin)
{
  // Discard reads after switching pins: with high-resistance sensors the ADC's sampling capacitor
  // still holds the previous pin's voltage ("ghosting"), which leaks one finger into another
  for (int i = 0; i < 4; i++)
    analogRead(pin);
  long sum = 0;
  for (int i = 0; i < ADC_SAMPLES; i++)
    sum += analogRead(pin);
  return sum / ADC_SAMPLES;
}

void loop()
{
  // 'r' over USB (Reset rotation button via usb_bridge.py) does the same as the /reset route
  if ((Serial.available() && Serial.read() == 'r') || resetRequested)
  {
    gyroX = gyroY = gyroZ = 0;
    resetRequested = false;
  }

  if (myQueueFlex1.isFull())
  {
    myQueueFlex1.dequeue();
  }
  if (myQueueFlex2.isFull())
  {
    myQueueFlex2.dequeue();
  }
  if (myQueueFlex3.isFull())
  {
    myQueueFlex3.dequeue();
  }
  if (myQueueFlex4.isFull())
  {
    myQueueFlex4.dequeue();
  }
  if (myQueueFlex5.isFull())
  {
    myQueueFlex5.dequeue();
  }
  if (myQueueGyrox.isFull())
  {
    myQueueGyrox.dequeue();
  }
  if (myQueueGyroy.isFull())
  {
    myQueueGyroy.dequeue();
  }
  if (myQueueGyroz.isFull())
  {
    myQueueGyroz.dequeue();
  }
  if (myQueueAccelx.isFull())
  {
    myQueueAccelx.dequeue();
  }
  if (myQueueAccely.isFull())
  {
    myQueueAccely.dequeue();
  }
  if (myQueueAccelz.isFull())
  {
    myQueueAccelz.dequeue();
  }
  JSONVar readings;
  // Gather readings from sensors and store in JSONVar
  flexorval = readAvg(flexorpin) * (1.25 / 2700.0);
  flexorval2 = readAvg(flexorpin2) * (1.25 / 3300.0);
  flexorval3 = readAvg(flexorpin3) * (1.25 / 3100.0);
  flexorval4 = readAvg(flexorpin4) * (1.25 / 4095.0);
  flexorval5 = readAvg(flexorpin5) * (1.25 / 4095.0);
  readings["glove"] = GLOVE_NAME;
  // Raw 0-4095 ADC of every ADC1 pin, so the dashboard terminal can show which pin each finger is on
  // and calibrate straight/bent per finger. Fingers: thumb 35, index 32, middle 39, ring 36, pinky 34.
  JSONVar raw;
  for (int i = 0; i < 5; i++) // the 5 flex sensor pins (36 = VP, 39 = VN)
  {
    packet.raw[i] = readAvg(LINK_PINS[i]);
    raw[String(LINK_PINS[i])] = packet.raw[i];
  }
  readings["raw"] = raw;
  readings["thumb"] = String(flexorval5);
  readings["Index"] = String(flexorval4);
  readings["Middle"] = String(flexorval3);
  readings["Ring"] = String(flexorval2);
  readings["Pinky"] = String(flexorval);
  if (hasMPU)
    readMPU();
  float gyroX_temp = g.gyro.x;
  if (abs(gyroX_temp) > gyroXerror)
  {
    gyroX += gyroX_temp / 100.00;
  }
  float gyroY_temp = g.gyro.y;
  if (abs(gyroY_temp) > gyroYerror)
  {
    gyroY += gyroY_temp / 140.00;
  }
  float gyroZ_temp = g.gyro.z;
  if (abs(gyroZ_temp) > gyroZerror)
  {
    gyroZ += gyroZ_temp / 180.00;
  }
  accX = a.acceleration.x;
  accY = a.acceleration.y;
  accZ = a.acceleration.z;
  readings["accX"] = String(accX);
  readings["accY"] = String(accY);
  readings["accZ"] = String(accZ);

  readings["gyroX"] = String(gyroX);
  readings["gyroY"] = String(gyroY);
  readings["gyroZ"] = String(gyroZ);
  String jsonString = JSON.stringify(readings);

  if ((millis() - lastTime) > gyroDelay)
  {
    // Send Events to the Web Server with the Sensor Readings
    events.send(jsonString.c_str(), "flex_sensor", millis());
    Serial.println(jsonString); // same reading over USB, one JSON object per line
    packet.acc[0] = accX;
    packet.acc[1] = accY;
    packet.acc[2] = accZ;
    packet.gyro[0] = gyroX;
    packet.gyro[1] = gyroY;
    packet.gyro[2] = gyroZ;
    if (USE_ESPNOW)
      esp_now_send(HUB_MAC, (const uint8_t *)&packet, sizeof(packet)); // and to the hub
    lastTime = millis();

    myQueueFlex1.enqueue(flexorval);
    myQueueFlex2.enqueue(flexorval2);
    myQueueFlex3.enqueue(flexorval3);
    myQueueFlex4.enqueue(flexorval4);
    myQueueFlex5.enqueue(flexorval5);
    myQueueGyrox.enqueue(normalize(gyroX, GYRO_MIN, GYRO_MAX, FLEX_MIN, FLEX_MAX));
    myQueueGyroy.enqueue(normalize(gyroY, GYRO_MIN, GYRO_MAX, FLEX_MIN, FLEX_MAX));
    myQueueGyroz.enqueue(normalize(gyroZ, GYRO_MIN, GYRO_MAX, FLEX_MIN, FLEX_MAX));
    myQueueAccelx.enqueue(normalize(accX, ACCEL_MIN, ACCEL_MAX, FLEX_MIN, FLEX_MAX));
    myQueueAccely.enqueue(normalize(accY, ACCEL_MIN, ACCEL_MAX, FLEX_MIN, FLEX_MAX));
    myQueueAccelz.enqueue(normalize(accZ, ACCEL_MIN, ACCEL_MAX, FLEX_MIN, FLEX_MAX));
    // delay(250);
    DataCSV_ML dataInstance;

    // Store readings in array
    for (int i = 0; i < 11; i++)
    {
      for (int k = 0; k < 12; k++)
      {
        int index = k + (i * 12);
        if (i == 0 && k < myQueueFlex1.getCount())
        {
          dataInstance.Avals[index] = myQueueFlex1.getAt(k);
        }
        else if (i == 1 && k < myQueueFlex2.getCount())
        {
          dataInstance.Avals[index] = myQueueFlex2.getAt(k);
        }
        else if (i == 2 && k < myQueueFlex3.getCount())
        {
          dataInstance.Avals[index] = myQueueFlex3.getAt(k);
        }
        else if (i == 3 && k < myQueueFlex4.getCount())
        {
          dataInstance.Avals[index] = myQueueFlex4.getAt(k);
        }
        else if (i == 4 && k < myQueueFlex5.getCount())
        {
          dataInstance.Avals[index] = myQueueFlex5.getAt(k);
        }
        else if (i == 5 && k < myQueueGyrox.getCount())
        {
          dataInstance.Avals[index] = myQueueGyrox.getAt(k);
        }
        else if (i == 6 && k < myQueueGyroy.getCount())
        {
          dataInstance.Avals[index] = myQueueGyroy.getAt(k);
        }
        else if (i == 7 && k < myQueueGyroz.getCount())
        {
          dataInstance.Avals[index] = myQueueGyroz.getAt(k);
        }
        else if (i == 8 && k < myQueueAccelx.getCount())
        {
          dataInstance.Avals[index] = myQueueAccelx.getAt(k);
        }
        else if (i == 9 && k < myQueueAccely.getCount())
        {
          dataInstance.Avals[index] = myQueueAccely.getAt(k);
        }
        else if (i == 10 && k < myQueueAccelz.getCount())
        {
          dataInstance.Avals[index] = myQueueAccelz.getAt(k);
        }
      }
    }

    // Check if in running mode
    if (mode == 1)
    {

      if (counter == 0)
      {
        Serial.println("Start action");
        delay(1000);
      }
      counter++;
      if (counter == 11)
      {
        GetKNN(k, dataInstance);

        counter = 0;
      }
    }
    else if (mode == 0)
    {
      // Used for training
      /*
      // Assign a label to the data
      dataInstance.label = "Label";
      // Output the data
      if (counter == 0)
      {
           Serial.println("Start action");
         delay(1000);
      }
      counter++;
      if (counter == 11)
      {
        std::cout << "";
        for (int i = 0; i < 132; i++)
        {
           std::cout << dataInstance.Avals[i] << ", ";
        }
          std::cout << "" << dataInstance.label << std::endl;
        counter = 0;

      }
      */
    }
  }
}
