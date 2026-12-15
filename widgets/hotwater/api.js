'use strict';

/** Widget API: reads what the app already holds (lib/widgets.js); never calls Itho. */
module.exports = {
  async get({ homey, query }) {
    return homey.app.widgetData('hotwater', query || {});
  },
};
