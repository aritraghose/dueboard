export const ASK_INSTRUCTIONS_MAX_LENGTH = 2000;
export const ASK_SHARED_CONTEXT_MAX_LENGTH = 5000;
/** What the columns allow: the limits before they were lowered, so longer saved text stays valid until it's edited. */
export const ASK_INSTRUCTIONS_COLUMN_MAX = 4000;
export const ASK_SHARED_CONTEXT_COLUMN_MAX = 8000;

export const ASK_MONTHLY_ANSWER_CAP_DEFAULT = 50;
export const ASK_MONTHLY_ANSWER_CAP_MAX = 50;
/** Answers a month one Ask page gives signed-in visitors, its owner's own tests included. */
export const ASK_SIGNED_IN_MONTHLY_ANSWERS = 150;

export const ASK_DOCUMENTS_MAX = 2;
export const ASK_DOCUMENT_MAX_LENGTH = 12000;
export const ASK_DOCUMENT_NAME_MAX_LENGTH = 120;
export const ASK_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

export const ASK_QUESTION_MAX_LENGTH = 500;
/** Logged-out visitors get less; signing in lifts them to the full limits. */
export const ASK_GUEST_QUESTION_MAX_LENGTH = 100;
export const ASK_ANSWER_MAX_LENGTH = 2000;

export const ASK_QUESTION_RETENTION_DAYS = 30;
export const ASK_QUESTIONS_LIST_LIMIT = 100;

export const ASK_VISITOR_IDLE_MS = 60 * 60_000;
export const ASK_VISITOR_HOURLY = 10;
export const ASK_GUEST_HOURLY = 5;
export const ASK_CONTEXT_EXCHANGES = 6;
export const ASK_THREAD_MAX = 50;
