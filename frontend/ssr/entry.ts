import { createSharePageHandler } from "../src/server/sharePage";
import type { SharePageConfig } from "../src/server/sharePageConfig";

declare const __SHARE_PAGE_CONFIG__: SharePageConfig;

export default createSharePageHandler(__SHARE_PAGE_CONFIG__);
