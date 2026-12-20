/*
 * api/_xqueue.mjs: the launch posts of @claudeusApp, in order (texts from marketing/x/posts.md). Private: never routed.
 * api/x-post.js posts one when its time comes. `at` is UTC. `needs: 'launch-open'` holds a post until launching by
 * reply is open (the coin has an address, the launcher is funded, X_DRY is off): those posts talk about replying to
 * launch, and nobody should reply into a bot that does not answer yet. Media are files the site serves.
 */
// Empty until Claudeus has its own X account and posts (the cron that drains it is off in vercel.json).
export const QUEUE = Object.freeze([]);
