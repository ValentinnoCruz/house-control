' House Control — Silent Windows Background Watchdog Launcher
' Starts scripts\watchdog.ps1 hidden, which keeps server\index.mjs (port 5200) running 24/7.
Set WshShell = CreateObject("WScript.Shell")
Set FSO = CreateObject("Scripting.FileSystemObject")
AppDir = FSO.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = AppDir

CmdWatchdog = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & AppDir & "\scripts\watchdog.ps1"""
WshShell.Run CmdWatchdog, 0, False
