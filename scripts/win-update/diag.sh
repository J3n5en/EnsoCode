set -e
mkdir -p fake/resources && cp /c/Windows/System32/whoami.exe fake/EnsoCode.exe && echo x > fake/resources/app.asar
npx electron-builder --win nsis --x64 --prepackaged fake --publish never -c.directories.output=dist-fake > /dev/null
CACHE=$(cygpath -u "$LOCALAPPDATA/electron-builder/Cache")
MAKE=$(find "$CACHE" -iname makensis.exe -path '*Bin*' | head -1)
PLUG=$(dirname "$(find "$CACHE" -iname nsis7z.dll | grep x86-unicode | head -1)")
STD=$(find node_modules/.pnpm -name StdUtils.nsh | head -1)
./installers/dist-before/EnsoCode-Setup-99.0.1.exe //S
export NSISDIR=$(cygpath -w "$(dirname "$(dirname "$MAKE")")")
for m in asuser-lnk asuser-exe shell-lnk shell-exe exec; do
  "$MAKE" "-DMODE=$m" "-DOUT=$(cygpath -w "$PWD/diag-$m.exe")" "-DPLUGINS=$(cygpath -w "$PLUG")" "-DSTDUTILS=$(cygpath -w "$PWD/$STD")" scripts/win-update/diag.nsi > nsis.log || { cat nsis.log; exit 1; }
done
echo "Physical ==="
node scripts/win-update/diag.mjs
powershell -Command "Get-Process | Sort-Object CPU -Descending | Select-Object -First 8 Name,CPU"
