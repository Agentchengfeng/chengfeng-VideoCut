import { createProjectFileChangeHub, detectBrowserCrossTab } from "../product/projectEvents";

/**
 * Share one native EventSource across every Studio file-change consumer.
 *
 * A Studio page can mount preview persistence, SDK session, transcript, cuts,
 * and edit-list listeners at the same time. Opening one HTTP/1.1 stream per
 * hook exhausts the browser's per-origin connection pool once media starts —
 * and so does one stream per open page, so pages also share one stream.
 */
const projectFileChangeHub = createProjectFileChangeHub({ crossTab: detectBrowserCrossTab() });

export const subscribeProjectFileChanges = projectFileChangeHub.subscribe;
