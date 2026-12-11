'use strict';

// Hardware the daemon has lost touch with, for the health badge and the fan
// cards. Two signs, both seen on a TL Flex fan whose cable to its controller
// came loose (the fan kept spinning on the controller's own default):
// - a screen that is set up but no longer on USB ("waiting_for_device"), and
// - a wired controller that reads 0 RPM while it is set to a fixed speed.

const MIN_FIXED_SPEED = 51; // 20% of 255: below this a fan may be meant to stop.

// The USB hub a device sits behind, such as "1-14.2" for "hid:1cbe:a018:1-14.2.3".
function usbParent(id) {
  const match = /:(\d+-[\d.]+)$/.exec(id || '');
  return match && match[1].includes('.') ? match[1].replace(/\.\d+$/, '') : null;
}

// Screens the daemon is waiting for, each named after the fan controller on
// the same USB hub (a TL Flex screen and its controller share one). Only a
// screen whose controller is still there counts: when the whole fan was taken
// out, the controller is gone too and there is nothing to warn about.
function missingScreens(telemetry, devices, nameOf) {
  const listed = new Set(devices.map((device) => device.device_id));
  const ids = new Set(Object.values(telemetry?.media_preparation || {})
    .filter((entry) => entry?.state === 'waiting_for_device' && typeof entry.device_id === 'string')
    .map((entry) => entry.device_id.replace(/^serial:/, ''))
    .filter((id) => !listed.has(id)));
  return [...ids].flatMap((id) => {
    const fan = hubFan(id, devices);
    return fan ? [{ id, fanId: fan.device_id, name: `${nameOf(fan)} screen` }] : [];
  });
}

// The one fan controller behind the same USB hub as a screen, or null when
// there is none or more than one (then the owner is unclear).
function hubFan(screenId, devices) {
  const parent = usbParent(screenId);
  const fans = parent ? devices.filter((device) => device.has_fan && usbParent(device.device_id) === parent) : [];
  return fans.length === 1 ? fans[0] : null;
}

// A wired receiver (TL Flex and the like) set to a fixed speed that reports
// only 0 RPM. An empty reading (just started) or a curve or motherboard setting
// doesn't count. Hubs with several ports are left out: an empty port reads 0.
function noReading(device, rpms, speed) {
  return device.has_fan === true && device.family === 'WiredReceiver'
    && typeof speed === 'number' && speed >= MIN_FIXED_SPEED
    && rpms.length > 0 && rpms.every((value) => value === 0);
}

module.exports = { hubFan, missingScreens, noReading };
