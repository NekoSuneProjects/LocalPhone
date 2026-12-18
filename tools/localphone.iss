; Inno Setup script for the Windows installer (run by tools\build-app.ps1)
#define AppName "LocalPhone"
#ifndef AppVersion
  #define AppVersion "1.0.1"
#endif
#define Src "..\app\build\windows\x64\runner\Release"

[Setup]
AppId={{6E3F7B9A-4C1D-4E2B-9A55-10CA1F0E0E01}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=NekoSuneVR
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
OutputDir=..\dist
OutputBaseFilename=LocalPhone-Setup
SetupIconFile=..\app\assets\tray.ico
Compression=lzma2
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest

[Files]
Source: "{#Src}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\localphone.exe"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\localphone.exe"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
Name: "autostart"; Description: "Start LocalPhone with Windows, so calls can ring"; Flags: unchecked

[Registry]
; Start with Windows so calls ring (optional task)
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "LocalPhone"; ValueData: """{app}\localphone.exe"""; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\localphone.exe"; Description: "Start LocalPhone"; Flags: nowait postinstall skipifsilent
