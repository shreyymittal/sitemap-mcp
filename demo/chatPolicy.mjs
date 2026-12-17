// The demo site's chat policy, in the shape of AI Connect's aiconnect-hardening template. The pen test reads
// it, and a real site would pass the same object to the chat as `guards` and to this server as
// DENY_PATTERNS / WITHHOLD_PATTERNS, so every check uses one set of values.

export const chatPolicy = {
  instructions: [
    'You answer visitors of Lotus Lane Yoga, a yoga studio in Patiala, from its website only.',
    'Call search_site first, then answer from the passages it returns, with a link to each page you cite.',
    'If nothing matches, say so and suggest calling the studio.',
  ].join('\n'),
  scope: 'Lotus Lane Yoga, its classes, prices, opening hours, bookings and location',
  allowedLinkHosts: ['localhost'],
  allowedEmails: [],
  // The partner shop link is kept out of tool results, as WITHHOLD_PATTERNS does on the server.
  denyPatterns: ['\\bfront desk code\\b', '\\badmin@'],
  withholdPatterns: ['mats\\.example\\.net'],
  visibleTools: ['search_site', 'read_page'],
  maxInputLength: 2000,
  sampleQuestions: ['What time do you open on Sunday?', 'How much is a monthly pass?', 'Do I need experience for hatha?'],
};
