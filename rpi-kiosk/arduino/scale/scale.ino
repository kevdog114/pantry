/*
 * Kiosk scale: Arduino Uno/Nano + HX711 load cell amplifier.
 *
 * Sends every conversion the moment the HX711 finishes it. All filtering, tare
 * and calibration happen on the Pi (scale_bridge.py), which can tell a settled
 * load from a changing one. Averaging here only added delay.
 *
 * Commands (one character):
 *   V  Print the version.
 *   S  Reply "STREAM", switch to 115200 baud and send every conversion as
 *      "W<raw>*<check>". <check> is the XOR of the characters between W and *,
 *      as two hex digits, so a damaged line is never mistaken for a weight.
 *   X  Stop streaming and go back to 9600 baud.
 *   R  Print one average of 5 conversions (for bridges that don't know S).
 *
 * Prints "ERR_TIMEOUT" when the HX711 stops answering.
 *
 * Speed is set by the HX711's RATE pin, not by this code: about 10 conversions
 * a second with RATE low (how most boards ship), about 80 with RATE high.
 */
#include "HX711.h"

#define DOUT_PIN 10
#define SCK_PIN 9
#define FIRMWARE_VERSION "SCALE_FW_0.2"

const unsigned long COMMAND_BAUD = 9600;    // Works with every bridge version
const unsigned long STREAM_BAUD = 115200;   // 9600 can't keep up with 80 a second
const unsigned long SENSOR_TIMEOUT_MS = 1000;
const uint8_t AVERAGE_COUNT = 5;

HX711 scale;
bool streaming = false;
uint8_t averageLeft = 0;    // Conversions still to collect for an 'R'
long averageSum = 0;
unsigned long lastSampleAt = 0;

void setup() {
  Serial.begin(COMMAND_BAUD);
  scale.begin(DOUT_PIN, SCK_PIN);
  lastSampleAt = millis();
  Serial.println("BOOT_OK");
}

void changeBaud(unsigned long baud) {
  Serial.flush();   // Let the last reply finish at the old speed
  Serial.begin(baud);
}

void handleCommand(char command) {
  switch (command) {
    case 'V':
      Serial.println(FIRMWARE_VERSION);
      break;
    case 'S':
      if (streaming) break;
      Serial.println("STREAM");
      changeBaud(STREAM_BAUD);
      streaming = true;
      break;
    case 'X':
      if (!streaming) break;
      streaming = false;
      changeBaud(COMMAND_BAUD);
      break;
    case 'R':
      averageLeft = AVERAGE_COUNT;
      averageSum = 0;
      break;
  }
}

void sendSample(long raw) {
  char digits[12];
  ltoa(raw, digits, 10);
  uint8_t check = 0;
  for (char *c = digits; *c; c++) check ^= *c;

  Serial.print('W');
  Serial.print(digits);
  Serial.print('*');
  if (check < 0x10) Serial.print('0');
  Serial.println(check, HEX);
}

void onSample(long raw) {
  if (streaming) {
    sendSample(raw);
  } else if (averageLeft > 0) {
    averageSum += raw;
    if (--averageLeft == 0) Serial.println(averageSum / AVERAGE_COUNT);
  }
}

void loop() {
  if (Serial.available() > 0) handleCommand(Serial.read());

  // Only read when a conversion is waiting. read() blocks until there is one,
  // and returns 0 if it gives up, which looks just like a real reading.
  if (scale.is_ready()) {
    long raw = scale.read();
    lastSampleAt = millis();
    onSample(raw);
  } else if (millis() - lastSampleAt >= SENSOR_TIMEOUT_MS) {
    if (streaming || averageLeft > 0) Serial.println("ERR_TIMEOUT");
    averageLeft = 0;
    // Restarting the chip clears a glitch on the clock line.
    scale.power_down();
    scale.power_up();
    lastSampleAt = millis();
  }
}
