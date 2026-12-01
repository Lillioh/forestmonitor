#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>

struct MicInputLevel {
  uint8_t slot;
  float dbfs;
};

inline int16_t micInputSample(const int32_t* stereo, size_t frame, uint8_t slot) {
  return static_cast<int16_t>(stereo[2 * frame + slot] >> 16);
}

inline void copyMicInput(const int32_t* stereo, int16_t* mono, size_t frames, uint8_t slot) {
  for (size_t frame = 0; frame < frames; ++frame) {
    mono[frame] = micInputSample(stereo, frame, slot);
  }
}

inline MicInputLevel measureMicInput(const int32_t* stereo, size_t frames) {
  int64_t sum[2]{};
  int64_t squared[2]{};
  for (size_t frame = 0; frame < frames; ++frame) {
    for (uint8_t slot = 0; slot < 2; ++slot) {
      const int16_t sample = micInputSample(stereo, frame, slot);
      sum[slot] += sample;
      squared[slot] += int64_t(sample) * sample;
    }
  }
  const double leftMean = static_cast<double>(sum[0]) / frames;
  const double rightMean = static_cast<double>(sum[1]) / frames;
  const double leftPower = static_cast<double>(squared[0]) / frames - leftMean * leftMean;
  const double rightPower = static_cast<double>(squared[1]) / frames - rightMean * rightMean;
  const uint8_t slot = rightPower > leftPower ? 1 : 0;
  const double power = slot == 1 ? rightPower : leftPower;
  const float dbfs = power > 0 ? 10.0f * std::log10(static_cast<float>(power) / (32768.0f * 32768.0f)) : -120.0f;
  return {slot, dbfs};
}
