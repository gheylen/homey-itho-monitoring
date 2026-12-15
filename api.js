'use strict';

/** The app's Web API, read by the settings page (settings/index.html). */
module.exports = {
  async getStatus({ homey }) {
    return homey.app.statusReport();
  },
};
