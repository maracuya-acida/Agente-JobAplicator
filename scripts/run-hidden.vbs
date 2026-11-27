' Lanza scripts\run-daily.cmd SIN ventana (estilo 0) y devuelve su codigo de salida
' al Programador de tareas. Asi cerrar una ventana no puede interrumpir la busqueda.
Dim shell, fso, here, code
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
code = shell.Run("cmd.exe /c """ & here & "\run-daily.cmd""", 0, True)
WScript.Quit code
