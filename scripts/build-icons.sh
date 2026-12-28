#!/bin/sh
# Rebuilds every app icon from the SVG files in icons/. Needs rsvg-convert and ImageMagick.
set -e
cd "$(dirname "$0")/.."
png() { rsvg-convert -w "$2" -h "${4:-$2}" "icons/$1.svg" -o "$3"; }

res=mobile/android/app/src/main/res
for pair in mdpi:1 hdpi:1.5 xhdpi:2 xxhdpi:3 xxxhdpi:4; do
  density=${pair%%:*}; scale=${pair##*:}
  png icon "$(awk "BEGIN{print int(48*$scale)}")" "$res/mipmap-$density/ic_launcher.png"
  png round "$(awk "BEGIN{print int(48*$scale)}")" "$res/mipmap-$density/ic_launcher_round.png"
  png foreground "$(awk "BEGIN{print int(108*$scale)}")" "$res/mipmap-$density/ic_launcher_foreground.png"
done

ios=mobile/ios/App/App/Assets.xcassets
png icon 1024 "$ios/AppIcon.appiconset/AppIcon-512@2x.png"
# The App Store rejects icons with an alpha channel.
mogrify -alpha off -define png:color-type=2 "$ios/AppIcon.appiconset/AppIcon-512@2x.png"
for name in splash-2732x2732 splash-2732x2732-1 splash-2732x2732-2; do png splash 2732 "$ios/Splash.imageset/$name.png"; done

mkdir -p desktop/build/appx desktop/assets store
for size in 16 24 32 48 64 128 256; do png desktop $size "/tmp/afterdark-$size.png"; done
convert /tmp/afterdark-16.png /tmp/afterdark-24.png /tmp/afterdark-32.png /tmp/afterdark-48.png /tmp/afterdark-64.png /tmp/afterdark-128.png /tmp/afterdark-256.png desktop/build/icon.ico
cp desktop/build/icon.ico desktop/assets/tray.ico
png desktop 256 desktop/assets/icon.png
png desktop 50 desktop/build/appx/StoreLogo.png
png desktop 44 desktop/build/appx/Square44x44Logo.png
png desktop 150 desktop/build/appx/Square150x150Logo.png
convert -size 310x150 xc:none desktop/build/appx/Square150x150Logo.png -gravity center -composite desktop/build/appx/Wide310x150Logo.png

png icon 512 store/google-play-icon-512.png
png feature 1024 store/google-play-feature-1024x500.png 500
