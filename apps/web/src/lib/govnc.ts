/** Current GoVNC viewer/server version staged under apps/web/public/govnc. */
export const GOVNC_VERSION = "1.3.7";

/**
 * Cache-busted viewer download URL. Browsers and intermediaries have been
 * known to cache the old GoVNC.exe at the bare path, which leaves operators
 * running a viewer that cannot open current session links.
 */
export const GOVNC_DOWNLOAD_URL = `/govnc/GoVNC.exe?v=${GOVNC_VERSION}`;
