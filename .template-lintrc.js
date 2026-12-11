'use strict';

module.exports = {
  extends: 'recommended',

  rules: {
    // {{moment-format}} renders in the BROWSER's timezone, which
    // bypasses the policy in app/utils/tz.js (instants render in
    // America/Los_Angeles; calendar strings are never wrapped in a
    // Date). 17 call sites had drifted onto it, each showing a
    // different date per viewer — invisible in CI, which runs UTC.
    // Use {{format-date}}, which routes to the policy, or bind a
    // calendar string straight through for <input type="date">.
    'no-restricted-invocations': [
      {
        names: ['moment-format'],
        message:
          'Use {{format-date}} instead — it applies the timezone policy in app/utils/tz.js. {{moment-format}} renders in the browser timezone (CC-295).',
      },
    ],
  },
};
