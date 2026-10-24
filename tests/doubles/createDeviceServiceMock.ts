import { posix as posixPath } from "node:path";
import type { DeviceService } from "src/services/device/DeviceService";
import { mock } from "vitest-mock-extended";

export type MockDeviceService = ReturnType<typeof createDeviceServiceMock>;

export function createDeviceServiceMock() {
  const sdrFiles = new Map<string, string>();
  let scanPath = "/koreader";

  const deviceServiceMock = mock<DeviceService>();

  // Configure mock implementations
  deviceServiceMock.getActiveScanPath.mockResolvedValue(scanPath);
  deviceServiceMock.findSdrDirectoriesWithMetadata.mockImplementation(async () =>
    Array.from(sdrFiles.keys()).map((sdrPath) =>
      posixPath.join(scanPath, sdrPath, "metadata.epub.lua"),
    ),
  );
  deviceServiceMock.readMetadataFileContent.mockImplementation(async (sdrDir: string) => {
    const sdrRelativePath = posixPath.relative(scanPath, sdrDir);
    return sdrFiles.get(sdrRelativePath) ?? null;
  });
  deviceServiceMock.findBookStatistics.mockResolvedValue(null);
  deviceServiceMock.clearCache.mockImplementation(() => sdrFiles.clear());

  return {
    // The actual mock object that implements the DeviceService interface
    mock: deviceServiceMock,
    // Test-only helper functions
    addSdrFile: (path: string, content: string) => sdrFiles.set(path, content),
    setScanPath: (path: string) => {
      scanPath = path;
    },
  };
}
