// spa/src/lib/conversations/peer-wrapper.ts — telling a queue line that holds another session's message from one the person typed.

// COMPAT(queue-peer-preface) revisit:2027-02-28 #4575 修好（daemon 分得出前言之後與跳脫形式的 peer 包裝）之後拿掉
// A peer's wrapper the daemon still calls the person's: at the start, or after one preface line that ends in a colon, plain or
// escaped (the transcript's rule, ccnorm leadingPeerWrapper). One quoted mid-sentence is the person's own words.
const PEER_WRAPPER = /^\s*(?:[^\n]{0,79}[:：][^\S\n]*\n\s*)?<\\?cross-session-message/u

export const holdsPeerWrapper = (text: string): boolean => PEER_WRAPPER.test(text)
