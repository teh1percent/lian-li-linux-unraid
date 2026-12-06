'use strict';

// Which server the app runs on: Unraid or AsgardOS. It only changes names
// people see (screen names, notices) and where storage stats come from.

const platform = { name: 'Unraid' };

function setPlatform(name) {
  platform.name = name === 'AsgardOS' ? 'AsgardOS' : 'Unraid';
}

const isAsgard = () => platform.name === 'AsgardOS';

module.exports = { platform, setPlatform, isAsgard };
