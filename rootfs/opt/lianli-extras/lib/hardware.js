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

// Screens the daemon is waiting for, each named after the fan on the same hub
// when there is one, so the person knows which fan to check.
function missingScreens(telemetry, devices, nameOf) {
  const listed = new Set(devices.map((device) => device.device_id));
  return Object.values(telemetry?.media_preparation || {})
    .filter((entry) => entry?.state === 'waiting_for_device' && typeof entry.device_id === 'string')
    .map((entry) => entry.device_id.replace(/^serial:/, ''))
    .filter((id) => !listed.has(id))
    .map((id) => {
      const parent = usbParent(id);
      const fan = parent && devices.find((device) => device.has_fan && usbParent(device.device_id) === parent);
      return { id, fanId: fan ? fan.device_id : null, name: fan ? `${nameOf(fan)} screen` : 'A fan screen' };
    });
}

// A wired fan set to a fixed speed whose controller reports only 0 RPM. An empty
// reading (just started) or a curve or motherboard setting doesn't count.
function noReading(device, rpms, speed) {
  return device.has_fan === true && !device.is_unbound_wireless
    && String(device.device_id).startsWith('hid:')
    && typeof speed === 'number' && speed >= MIN_FIXED_SPEED
    && rpms.length > 0 && rpms.every((value) => value === 0);
}

module.exports = { missingScreens, noReading, usbParent };
