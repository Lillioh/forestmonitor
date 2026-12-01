#include <Arduino.h>
#include <Preferences.h>
#include <TinyGPS++.h>
#include <WiFi.h>
#include <cmath>
#include <esp_err.h>
#include "cJSON.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "ClockSync.h"
#include "MicInput.h"
#include "node_config.h"

constexpr float START_THRESHOLD_DBFS = -32.0f;
constexpr int kSampleRate = 22050;
constexpr int kBlockFrames = 441;
constexpr int kCaptureBlocks = 100;
constexpr int kBlockUs = kBlockFrames * 1000000LL / kSampleRate;
constexpr int kBlocksPerPage = 10;
constexpr int kPageCount = 10;
constexpr int kBufferedBlocks = kBlocksPerPage * kPageCount;
constexpr int kOutstandingClips = 3;
constexpr uint8_t kInterruptedClip = UINT8_MAX;
constexpr size_t kPcmBytes = kCaptureBlocks * kBlockFrames * sizeof(int16_t);
constexpr int64_t kGpsPositionMaxAgeUs = 5000000;
constexpr int64_t kGpsUtcMaxAgeUs = 1500000;
constexpr uint32_t kGpsReportIntervalMs = 5 * 60 * 1000;
constexpr uint32_t kLocationTimeoutMs = 1000;
constexpr uint64_t kMaxEventId = 9007199254740991ULL;
constexpr uint64_t kCounterReservation = 256;
static_assert(kPcmBytes == 88200, "The Pi expects two seconds of mono signed PCM.");
static_assert(kBufferedBlocks < kInterruptedClip, "Audio block indices must exclude the interruption marker.");

struct GpsReading {
  double latitude = 0;
  double longitude = 0;
  int64_t fixAtUs = 0;
  int64_t utcAtUs = 0;
  char utc[28]{};
  bool fix() const { return fixAtUs != 0; }
};

struct ClipStart {
  int64_t firstSampleUs;
  GpsReading gps;
  float levelDbfs;
  uint8_t slot;
};

HardwareSerial gpsPort(2);
TinyGPSPlus decoder;
portMUX_TYPE gpsLock = portMUX_INITIALIZER_UNLOCKED;
GpsReading latestGps;
QueueHandle_t freeBlocks = nullptr;
QueueHandle_t recordedBlocks = nullptr;
QueueHandle_t clips = nullptr;
QueueHandle_t i2sStamps = nullptr;
SemaphoreHandle_t clipBudget = nullptr;
SemaphoreHandle_t manualRequest = nullptr;
SemaphoreHandle_t i2sOverflow = nullptr;
int16_t* buffers[kPageCount]{};
int32_t stereo[kBlockFrames * 2];
int16_t pcm[kBlockFrames];
Preferences counters;
ClockSync piClock;
uint64_t lastEventId = 0;
uint64_t reservedThrough = 0;
bool running = false;
bool hadNetwork = false;
uint32_t lastGpsAttemptMs = 0;
bool gpsReportAttempted = false;

void gpsTask(void*) {
  GpsReading reading;
  for (;;) {
    while (gpsPort.available()) {
      if (!decoder.encode(gpsPort.read())) continue;
      const int64_t now = esp_timer_get_time();
      if (decoder.location.isUpdated() && decoder.location.isValid()) {
        reading.latitude = decoder.location.lat();
        reading.longitude = decoder.location.lng();
        reading.fixAtUs = now;
      }
      if (decoder.date.isValid() && decoder.date.age() < 1200 &&
          decoder.time.isValid() && decoder.time.isUpdated()) {
        const unsigned year = decoder.date.year();
        if (year >= 2026 && year <= 2099) {
          snprintf(reading.utc, sizeof(reading.utc), "%04u-%02u-%02uT%02u:%02u:%02u.%03uZ",
                   year, unsigned(decoder.date.month()), unsigned(decoder.date.day()),
                   unsigned(decoder.time.hour()), unsigned(decoder.time.minute()),
                   unsigned(decoder.time.second()), unsigned(decoder.time.centisecond()) * 10);
          reading.utcAtUs = now;
        }
      }
      portENTER_CRITICAL(&gpsLock);
      latestGps = reading;
      portEXIT_CRITICAL(&gpsLock);
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

GpsReading gpsAtSnapshot() {
  portENTER_CRITICAL(&gpsLock);
  GpsReading reading = latestGps;
  portEXIT_CRITICAL(&gpsLock);
  const int64_t now = esp_timer_get_time();
  if (now - reading.fixAtUs >= kGpsPositionMaxAgeUs) reading.fixAtUs = 0;
  if (now - reading.utcAtUs >= kGpsUtcMaxAgeUs) reading.utc[0] = '\0';
  return reading;
}

bool IRAM_ATTR stampBlock(i2s_chan_handle_t, i2s_event_data_t*, void*) {
  const int64_t endUs = esp_timer_get_time();
  BaseType_t wake = pdFALSE;
  if (xQueueSendFromISR(i2sStamps, &endUs, &wake) != pdTRUE) {
    xSemaphoreGiveFromISR(i2sOverflow, &wake);
  }
  return wake == pdTRUE;
}

bool IRAM_ATTR markI2sOverflow(i2s_chan_handle_t, i2s_event_data_t*, void*) {
  BaseType_t wake = pdFALSE;
  xSemaphoreGiveFromISR(i2sOverflow, &wake);
  return wake == pdTRUE;
}

esp_err_t openMicrophone(i2s_chan_handle_t& channel) {
  i2s_chan_config_t config = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  config.dma_desc_num = 6;
  config.dma_frame_num = kBlockFrames;
  esp_err_t result = i2s_new_channel(&config, nullptr, &channel);
  if (result != ESP_OK) return result;
  i2s_std_config_t mic{};
  mic.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(kSampleRate);
  mic.slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_STEREO);
  mic.gpio_cfg.mclk = I2S_GPIO_UNUSED;
  mic.gpio_cfg.bclk = GPIO_NUM_32;
  mic.gpio_cfg.ws = GPIO_NUM_25;
  mic.gpio_cfg.dout = I2S_GPIO_UNUSED;
  mic.gpio_cfg.din = GPIO_NUM_27;
  i2s_event_callbacks_t callbacks{};
  callbacks.on_recv = stampBlock;
  callbacks.on_recv_q_ovf = markI2sOverflow;
  result = i2s_channel_init_std_mode(channel, &mic);
  if (result == ESP_OK) result = i2s_channel_register_event_callback(channel, &callbacks, nullptr);
  if (result == ESP_OK) result = i2s_channel_enable(channel);
  if (result != ESP_OK) {
    i2s_del_channel(channel);
    channel = nullptr;
  }
  return result;
}

bool initializeAudio() {
  freeBlocks = xQueueCreate(kBufferedBlocks, sizeof(uint8_t));
  recordedBlocks = xQueueCreate(kBufferedBlocks + kOutstandingClips, sizeof(uint8_t));
  clips = xQueueCreate(kOutstandingClips, sizeof(ClipStart));
  clipBudget = xSemaphoreCreateCounting(kOutstandingClips, kOutstandingClips);
  manualRequest = xSemaphoreCreateBinary();
  i2sStamps = xQueueCreate(8, sizeof(int64_t));
  i2sOverflow = xSemaphoreCreateBinary();
  if (!freeBlocks || !recordedBlocks || !clips || !clipBudget || !manualRequest || !i2sStamps || !i2sOverflow) return false;
  for (auto& page : buffers) {
    page = static_cast<int16_t*>(heap_caps_malloc(kBlocksPerPage * sizeof(pcm), MALLOC_CAP_8BIT | MALLOC_CAP_INTERNAL));
    if (!page) return false;
  }
  for (uint8_t index = 0; index < kBufferedBlocks; ++index) xQueueSend(freeBlocks, &index, 0);
  return true;
}

int16_t* pcmBlock(uint8_t index) {
  return buffers[index / kBlocksPerPage] + (index % kBlocksPerPage) * kBlockFrames;
}

bool publishBlock() {
  uint8_t index;
  if (xQueueReceive(freeBlocks, &index, 0) != pdTRUE) return false;
  memcpy(pcmBlock(index), pcm, sizeof(pcm));
  // Recorded blocks occupy one pool slot each. Extra queue space holds one abort marker per clip.
  xQueueSend(recordedBlocks, &index, portMAX_DELAY);
  return true;
}

void interruptClip() {
  uint8_t marker = kInterruptedClip;
  xQueueSend(recordedBlocks, &marker, portMAX_DELAY);
}

bool readBlock(i2s_chan_handle_t channel, int64_t& endUs) {
  size_t got = 0;
  return i2s_channel_read(channel, stereo, sizeof(stereo), &got, 350) == ESP_OK &&
         got == sizeof(stereo) && xQueueReceive(i2sStamps, &endUs, pdMS_TO_TICKS(80)) == pdTRUE &&
         xSemaphoreTake(i2sOverflow, 0) != pdTRUE;
}

void captureSession() {
  i2s_chan_handle_t channel = nullptr;
  xQueueReset(i2sStamps);
  xSemaphoreTake(i2sOverflow, 0);
  if (openMicrophone(channel) != ESP_OK) {
    Serial.println("[MIC] Could not start I2S.");
    return;
  }
  int64_t endUs = 0;
  bool valid = true;
  for (int i = 0; i < 15 && valid; ++i) valid = readBlock(channel, endUs);
  int blocksRemaining = 0;
  uint8_t captureSlot = 0;
  bool reportedFull = false;
  while (valid && readBlock(channel, endUs)) {
    if (blocksRemaining) {
      copyMicInput(stereo, pcm, kBlockFrames, captureSlot);
      if (publishBlock()) {
        --blocksRemaining;
      } else {
        interruptClip();
        blocksRemaining = 0;
        reportedFull = true;
        Serial.println("[MIC] Audio buffer full; recording interrupted.");
      }
      continue;
    }
    const MicInputLevel input = measureMicInput(stereo, kBlockFrames);
    const bool manual = xSemaphoreTake(manualRequest, 0) == pdTRUE;
    if (!manual && input.dbfs < START_THRESHOLD_DBFS) {
      reportedFull = false;
      continue;
    }
    if (xSemaphoreTake(clipBudget, 0) != pdTRUE) {
      if (manual) xSemaphoreGive(manualRequest);
      if (!reportedFull) Serial.println("[MIC] Audio queue full; a trigger could not be queued.");
      reportedFull = true;
      continue;
    }
    captureSlot = input.slot;
    copyMicInput(stereo, pcm, kBlockFrames, captureSlot);
    if (!publishBlock()) {
      xSemaphoreGive(clipBudget);
      if (manual) xSemaphoreGive(manualRequest);
      if (!reportedFull) Serial.println("[MIC] Audio buffer full; a trigger could not be queued.");
      reportedFull = true;
      continue;
    }
    const ClipStart clip{endUs - kBlockUs, gpsAtSnapshot(), input.dbfs, captureSlot};
    xQueueSend(clips, &clip, portMAX_DELAY);
    blocksRemaining = kCaptureBlocks - 1;
    reportedFull = false;
  }
  if (blocksRemaining) interruptClip();
  i2s_channel_disable(channel);
  i2s_del_channel(channel);
}

void captureTask(void*) {
  for (;;) {
    captureSession();
    Serial.println("[MIC] Capture interrupted; restarting I2S.");
    vTaskDelay(pdMS_TO_TICKS(100));
  }
}

bool reserveIds() {
  const uint64_t room = kMaxEventId - reservedThrough;
  const uint64_t next = reservedThrough + min(kCounterReservation, room);
  if (!room || counters.putULong64(NODE_ID, next) != sizeof(next)) return false;
  reservedThrough = next;
  return true;
}

uint64_t nextEventId() {
  if (lastEventId == reservedThrough && !reserveIds()) return 0;
  return ++lastEventId;
}

bool writeAll(esp_http_client_handle_t client, const void* data, size_t length) {
  const char* cursor = static_cast<const char*>(data);
  while (length) {
    const int written = esp_http_client_write(client, cursor, length);
    if (written <= 0) return false;
    cursor += written;
    length -= written;
  }
  return true;
}

bool streamAudio(esp_http_client_handle_t client, bool& transportOk) {
  for (int n = 0; n < kCaptureBlocks; ++n) {
    uint8_t index;
    xQueueReceive(recordedBlocks, &index, portMAX_DELAY);
    if (index == kInterruptedClip) return false;
    if (transportOk) transportOk = writeAll(client, pcmBlock(index), sizeof(pcm));
    // Release each block after sending it; the Pi may still be classifying the preceding clip.
    xQueueSend(freeBlocks, &index, portMAX_DELAY);
  }
  return true;
}

bool acknowledged(const char* reply, const char* eventId) {
  cJSON* root = cJSON_ParseWithOpts(reply, nullptr, true);
  if (!root) return false;
  const cJSON* accepted = cJSON_GetObjectItemCaseSensitive(root, "accepted");
  const cJSON* id = cJSON_GetObjectItemCaseSensitive(root, "event_id");
  const bool matches = cJSON_IsTrue(accepted) && cJSON_IsString(id) && strcmp(id->valuestring, eventId) == 0;
  cJSON_Delete(root);
  return matches;
}

int postObservation(uint64_t id, const GpsReading& gps, const ClipStart* clip) {
  char url[sizeof(PI_BASE_URL) + sizeof("/location")];
  snprintf(url, sizeof(url), "%s/%s", PI_BASE_URL, clip ? "upload" : "location");
  char bearer[sizeof(NODE_TOKEN) + sizeof("Bearer ")];
  snprintf(bearer, sizeof(bearer), "Bearer %s", NODE_TOKEN);
  char eventId[21], latitude[24], longitude[24];
  snprintf(eventId, sizeof(eventId), "%llu", (unsigned long long)id);
  snprintf(latitude, sizeof(latitude), "%.8f", gps.latitude);
  snprintf(longitude, sizeof(longitude), "%.8f", gps.longitude);
  char locationBody[128];
  int length = kPcmBytes;
  if (!clip) {
    length = gps.fix()
        ? snprintf(locationBody, sizeof(locationBody),
                   R"({"node_id":"%s","gps_fix":true,"latitude":%s,"longitude":%s})", NODE_ID, latitude, longitude)
        : snprintf(locationBody, sizeof(locationBody), R"({"node_id":"%s","gps_fix":false})", NODE_ID);
    if (length < 0 || size_t(length) >= sizeof(locationBody)) return -1;
  }

  esp_http_client_config_t config{};
  config.url = url;
  config.method = HTTP_METHOD_POST;
  config.timeout_ms = clip ? 15000 : kLocationTimeoutMs;
  config.disable_auto_redirect = true;
  esp_http_client_handle_t client = esp_http_client_init(&config);
  bool ok = client && esp_http_client_set_header(client, "Authorization", bearer) == ESP_OK &&
            esp_http_client_set_header(client, "X-Event-ID", eventId) == ESP_OK &&
            esp_http_client_set_header(client, "Content-Type", clip ? "application/octet-stream" : "application/json") == ESP_OK;
  if (ok && gps.fix()) ok = esp_http_client_set_header(client, "X-GPS-Source", "gnss") == ESP_OK;
  const GpsReading clockReading = gpsAtSnapshot();
  if (ok && clockReading.utc[0]) ok = esp_http_client_set_header(client, "X-GPS-UTC", clockReading.utc) == ESP_OK;
  if (ok && clip) {
    ok = esp_http_client_set_header(client, "X-Node-ID", NODE_ID) == ESP_OK &&
         esp_http_client_set_header(client, "X-GPS-Fix", gps.fix() ? "1" : "0") == ESP_OK &&
         esp_http_client_set_header(client, "X-Sample-Rate", "22050") == ESP_OK &&
         piClock.writeCaptureHeaders(client, clip->firstSampleUs);
    if (ok && gps.fix()) {
      ok = esp_http_client_set_header(client, "X-GPS-Lat", latitude) == ESP_OK &&
           esp_http_client_set_header(client, "X-GPS-Lng", longitude) == ESP_OK;
    }
  }

  ok = ok && esp_http_client_open(client, length) == ESP_OK;
  bool complete = true;
  if (clip) complete = streamAudio(client, ok);
  else if (ok) ok = writeAll(client, locationBody, length);

  int status = complete ? -1 : -3;
  if (complete && ok && esp_http_client_fetch_headers(client) >= 0) {
    status = esp_http_client_get_status_code(client);
    char reply[1024];
    const int count = esp_http_client_read_response(client, reply, sizeof(reply) - 1);
    reply[count > 0 ? count : 0] = '\0';
    if (count > 0) Serial.println(reply);
    if (status == 200 && (count <= 0 || count == int(sizeof(reply) - 1) || !acknowledged(reply, eventId))) status = -2;
  }
  if (client) esp_http_client_cleanup(client);
  return status;
}

void setup() {
  Serial.begin(115200);
  gpio_deep_sleep_hold_dis();
  gpio_hold_dis(GPIO_NUM_32);
  gpio_hold_dis(GPIO_NUM_25);
  if ((strcmp(NODE_ID, "node_A") && strcmp(NODE_ID, "node_B") && strcmp(NODE_ID, "node_C")) ||
      strlen(NODE_TOKEN) < 32 || strcmp(WIFI_SSID, "YOUR_WIFI_NAME") == 0 ||
      strcmp(WIFI_PASSWORD, "YOUR_HOTSPOT_PASSWORD") == 0) {
    Serial.println("Set your Wi-Fi, Pi URL, node ID and token in node_config.h.");
    return;
  }
  if (!counters.begin("forest-monitor")) {
    Serial.println("Unable to open the saved event counter.");
    return;
  }
  lastEventId = reservedThrough = counters.getULong64(NODE_ID, 0);
  if (lastEventId >= kMaxEventId || !reserveIds() || !initializeAudio()) {
    Serial.println("Unable to reserve event IDs or allocate the audio buffer.");
    return;
  }

  gpsPort.setRxBufferSize(2048);
  gpsPort.begin(9600, SERIAL_8N1, 16, -1);
  if (xTaskCreate(gpsTask, "gps", 4096, nullptr, 2, nullptr) != pdPASS ||
      xTaskCreate(captureTask, "capture", 4096, nullptr, 3, nullptr) != pdPASS) {
    Serial.println("Unable to start GPS or microphone capture.");
    return;
  }

  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("%s listening at %.1f dBFS. Press R for a manual clip.\n", NODE_ID, START_THRESHOLD_DBFS);
  running = true;
}

void loop() {
  if (!running) {
    delay(100);
    return;
  }
  while (Serial.available()) {
    const int key = Serial.read();
    if (key == 'R' || key == 'r') xSemaphoreGive(manualRequest);
  }

  const bool online = WiFi.status() == WL_CONNECTED;
  if (!online) {
    if (hadNetwork) piClock.poll(false, PI_BASE_URL, NODE_ID, NODE_TOKEN);
    hadNetwork = false;
    delay(10);
    return;
  }
  if (!hadNetwork) {
    Serial.printf("[WI-FI] Connected: %s\n", WiFi.localIP().toString().c_str());
    hadNetwork = true;
  }

  const uint32_t now = millis();
  if (!gpsReportAttempted || now - lastGpsAttemptMs >= kGpsReportIntervalMs) {
    gpsReportAttempted = true;
    lastGpsAttemptMs = now;
    const uint64_t id = nextEventId();
    if (id) {
      const GpsReading gps = gpsAtSnapshot();
      const int status = postObservation(id, gps, nullptr);
      Serial.printf("[GPS] %s HTTP %d\n", gps.fix() ? "Live fix" : "Waiting for fix", status);
    }
    return;
  }

  ClipStart clip;
  if (xQueueReceive(clips, &clip, 0) == pdTRUE) {
    const uint64_t id = nextEventId();
    if (!id) {
      bool discard = false;
      streamAudio(nullptr, discard);
      Serial.println("[AUDIO] Event counter unavailable; clip discarded.");
    } else {
      Serial.printf("[AUDIO] Event %llu triggered at %.1f dBFS on I2S %s; streaming immediately.\n",
                    (unsigned long long)id, clip.levelDbfs, clip.slot == 0 ? "left" : "right");
      const int status = postObservation(id, clip.gps, &clip);
      Serial.printf("[AUDIO] Event %llu HTTP %d%s\n", (unsigned long long)id, status,
                    status == 200 ? "" : " (clip not acknowledged)");
    }
    xSemaphoreGive(clipBudget);
    piClock.poll(WiFi.status() == WL_CONNECTED, PI_BASE_URL, NODE_ID, NODE_TOKEN);
    return;
  }

  piClock.poll(true, PI_BASE_URL, NODE_ID, NODE_TOKEN);
  delay(2);
}
