import { CacheManager } from "src/lib/cache";
import type { Logger } from "src/lib/core/Logger";

export function createCacheManagerMock(logger: Logger): CacheManager {
  return new CacheManager(logger);
}
