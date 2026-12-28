function normalizeVersion(value) {
  const match = String(value || "").trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+)(?:\.(\d+))?)?(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;

  const numbers = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
  if (match[4] !== undefined) numbers.push(Number(match[4]));
  if (!numbers.every(Number.isSafeInteger)) return null;
  return `${numbers.join(".")}${match[5] ? `-${match[5]}` : ""}`;
}

function compareVersions(left, right) {
  const leftVersion = versionParts(left);
  const rightVersion = versionParts(right);
  if (!leftVersion || !rightVersion) return 0;

  for (let index = 0; index < 4; index += 1) {
    const leftNumber = leftVersion.numbers[index] || 0;
    const rightNumber = rightVersion.numbers[index] || 0;
    if (leftNumber !== rightNumber) return leftNumber > rightNumber ? 1 : -1;
  }
  if (leftVersion.prerelease === rightVersion.prerelease) return 0;
  if (!leftVersion.prerelease) return 1;
  if (!rightVersion.prerelease) return -1;
  return leftVersion.prerelease.localeCompare(rightVersion.prerelease, undefined, { numeric: true });
}

function versionParts(value) {
  const normalized = normalizeVersion(value);
  if (!normalized) return null;

  const separator = normalized.indexOf("-");
  const numbers = separator === -1 ? normalized : normalized.slice(0, separator);
  const prerelease = separator === -1 ? "" : normalized.slice(separator + 1);
  return { numbers: numbers.split(".").map(Number), prerelease };
}

module.exports = { compareVersions, normalizeVersion };
