# Sofa Club updates

Public files the Sofa Club apps download to update themselves (`update.json` and `update/<version>/`).
The apps fetch them through https://sofaclub.pages.dev/updates/, so this repo can move to another owner without breaking anything.
The app's source code lives in a private repo. Nothing secret is stored here.

## Fire TV app
Easiest install: in the Downloader app, type `sofaclub.pages.dev/tv.apk`.
`tv/SofaClub-tv.apk` is the latest Fire TV / Android TV app (`tv/latest.json` says which version it is). After the first install it updates itself.
