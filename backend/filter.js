// Flags messages that probably contain offensive language. They are still delivered;
// the recipient sees them covered and can choose to reveal them.
const { RegExpMatcher, englishDataset, englishRecommendedTransformers } = require('obscenity');

const matcher = new RegExpMatcher({ ...englishDataset.build(), ...englishRecommendedTransformers });

// The built-in list is English. Add other languages with BLOCKED_TERMS="word one,word two".
const extraTerms = (process.env.BLOCKED_TERMS || '')
  .split(',').map(term => term.trim().toLowerCase()).filter(Boolean);

function isSensitive(text) {
  if (!text) return false;
  const lower = String(text).toLowerCase();
  return matcher.hasMatch(lower) || extraTerms.some(term => lower.includes(term));
}

module.exports = { isSensitive };
