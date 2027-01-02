// spa/src/lib/conversations/peer-wrapper.ts — telling a queue line that holds another session's message from one the person typed.

// COMPAT(queue-peer-preface) revisit:2027-02-28 所有在用的 daemon 都有 #4575 之後拿掉
// A peer's wrapper an older daemon still calls the person's: at the start, or after one preface line that ends in a colon, plain
// or escaped, the opening tag whole and not self-closing (ccnorm peerPrompt). One quoted mid-sentence is the person's own words.
const PEER_WRAPPER = /^\s*(?:[^\n]{0,79}[:：][^\S\n]*\n\s*)?<\\?cross-session-message(?:[ \t\n\v\f\r][^<>]*)?(?<!\/)>/u

export const holdsPeerWrapper = (text: string): boolean => PEER_WRAPPER.test(text)
