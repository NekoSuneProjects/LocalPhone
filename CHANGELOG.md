# Changelog

## 1.0.3

### New
- New address: https://localphone.nekosunevr.co.uk. The apps switch to it by themselves and you stay logged in
- Website: download buttons for Windows, Android and Linux, with the newest version and how long ago it was built and released
- Homepage at /, with log in (/login) and sign up (/signup). The web app moved to /app
- Terms (/tos) and Privacy Policy (/privacy)

## 1.0.2

### New
- Credits: see your balance in Settings. Nothing costs credits yet, all calls are still free
- Android: earn credits by watching an ad, if your server has this switched on. Ads only play when you ask for one
- New logo

## 1.0.1

### New
- One number per account, and US accounts choose it by state (UK numbers are random). Burn it to get a new one, once every 30 days; a burned number is never used again
- Staff can flag a number as scam, fraud or abuse: everyone sees a warning on calls and texts
- Scam detection: numbers reported by several people, sending scam texts, or contacting many strangers get a "possible scam" warning until staff check them
- Verified names for businesses
- Callers are told when the other person is already in another call

### Fixed
- Calls start ringing faster
- Android: calls pop up with the caller's name while the app is closed (Stay connected is now on from the start)
- Phones stop ringing as soon as the call goes to voicemail
- "Ring my other phones" works (DESTINATION_OUT_OF_ORDER)
- Deleted voicemails leave the page at once, also when deleted by phone; the website has a delete button
- Keypad choices on the Support line work while the voice is still talking

### Good to know
- Update your server first: most of this needs the new server
- Windows: run the new installer over the old version. Your login stays
- Android: coming from 1.0.0 or a test version, uninstall it **one last time**. From 1.0.1 on, updates install over the old version

## 1.0.0

The first release of LocalPhone: your own private phone network, with apps for Windows, Linux and Android, and a website.

> **LocalPhone is not a real phone service.** Numbers only work inside LocalPhone. It cannot call real phone numbers, and it **cannot call emergency services**. Use a real phone for 911, 999 or 112.

### Calls
- Voice and video calls, with camera and screen sharing you can switch on or off during the call
- Call from the website too: no app needed. Keep the page open to be called
- Mute, hold with music, keypad, call waiting, transfer, and joining two calls together
- Conference rooms: everyone who dials `*3` and the same room number talks together, for example `*3100`
- Forwarding, Do Not Disturb, blocking, speed dial, ringtones per contact, and call recording (both sides are told)
- If someone is offline, busy or does not answer, you can leave a voicemail

### Texts and contacts
- Texts with pictures and files, groups, replies, reactions, read receipts and scheduled messages
- Contacts are saved to your account, so they are the same in every app and on the website
- Texts, calls and contacts update by themselves: no refreshing

### Voicemail and service numbers
- Voicemail: `*86` or hold 1. No PIN needed from your own phone
- Support: `611` or `0`
- Echo test, to check your sound: `*43`
- The service numbers work in every country

### Numbers
- UK numbers look like `07700 900123`, US numbers like `(202) 555-0123`
- All numbers come from ranges reserved for films and TV, so they never belong to a real person

### Servers
- The app connects to the LocalPhone server by itself. Use the self-host switch to connect to your own server
- Run your own server with Docker. No paid service or outside account is needed
- Optional: Discord, Home Assistant, Alexa and desk phones

### Fixed since the test versions
- Calls could not connect through Cloudflare or a web proxy
- The app could show "not connected" after logging in again, so calls failed with `DESTINATION_OUT_OF_ORDER`
- Keypad presses during a call were not sent on Windows and Linux, so voicemail did not react to them
- Holding 1 for voicemail was shown as a call to support
- UK accounts could not call other numbers, and US accounts could not call UK numbers ("not in the LocalPhone network")
- `*86` and other service numbers did not work for UK accounts
- Old `01632` numbers are replaced with a new number automatically. Your texts and contacts are kept

### Good to know
- Windows may show a "Windows protected your PC" message, because the installer is not signed with a paid certificate
- Android: if you installed a test version, uninstall it first. Your texts and contacts stay on the server
- Linux: screen sharing needs an X11 session ("Xorg" on the login screen). Wayland is not supported yet
- Your server must be up to date for website calls, and for voicemail without a PIN
