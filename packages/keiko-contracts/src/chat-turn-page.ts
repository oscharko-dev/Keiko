// One page holds one connection for all of its Chat turns: a browser keeps six HTTP/1.1 connections
// per origin, and a turn that held one for as long as its model wrote let five parallel chats take
// every one of them. The page opens this stream, sends each turn as a short request that names the
// page in the header, and receives the turn's response (status, headers, body) as frames here.
export const CHAT_TURN_PAGE_PATH = "/api/desktop/chat/turns";
/** Ends one carried turn whose reader left: the connection it would have dropped is the page's. */
export const CHAT_TURN_PAGE_LEAVE_PATH = "/api/desktop/chat/turns/leave";
export const CHAT_TURN_PAGE_HEADER = "x-keiko-chat-page";
/** On the short answer to a request that named a page: who answers the turn. */
export const CHAT_TURN_CARRIED_HEADER = "x-keiko-chat-carried";
/** The turn's response arrives on the page's stream. */
export const CHAT_TURN_CARRIED = "1";
/** The page cannot carry the turn, which did not start: it may be sent once more without a page. */
export const CHAT_TURN_NOT_CARRIED = "0";
/** The page is unknown, full or another session's. */
export const CHAT_TURN_PAGE_UNAVAILABLE = "CHAT_TURN_PAGE_UNAVAILABLE";
