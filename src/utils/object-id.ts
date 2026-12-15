/** Hex characters in a MongoDB ObjectId. */
export const OBJECT_ID_LENGTH = 24;

/** A MongoDB ObjectId as 24 hex characters; anything else can never match a stored id. */
export const OBJECT_ID = new RegExp(`^[a-f0-9]{${OBJECT_ID_LENGTH}}$`, "i");

/** Longest `:id` route param accepted before the id check: a malformed id still gets a 404. */
export const ID_PARAM_MAX_LENGTH = 64;
