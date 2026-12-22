# Sofa Club updates

Public files the Sofa Club apps download to update themselves (`update.json` and `update/<version>/`).
The apps fetch them through https://sofaclub.pages.dev/updates/, so this repo can move to another owner without breaking anything.
The app's source code lives in a private repo. Nothing secret is stored here.

## Fire TV app
Easiest install: in the Downloader app, type `sofaclub.pages.dev/tv.apk`.
`tv/SofaClub-tv.apk` is the latest Fire TV / Android TV app (`tv/latest.json` says which version it is). After the first install it updates itself.

## Android phone app
On the phone, open `sofaclub.pages.dev/android.apk` and allow the browser to install apps when asked.
`android/SofaClub-android.apk` is the latest version (`android/latest.json` says which one it is). After the first install it updates itself. This is separate from the Fire TV app.

## Windows app
On the PC, open `sofaclub.pages.dev/windows` and run the installer. It lives in this repo's [windows release](https://github.com/Sofa-Club/sofaclub-updates/releases/tag/windows) because it's too big for the repo itself.
Windows may say "Windows protected your PC" the first time: choose More info, then Run anyway. After that the app updates its screens itself from `update.json`.
