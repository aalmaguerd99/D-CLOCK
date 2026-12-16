!macro customInit
  ; Mata cualquier instancia de D-CLOCK corriendo antes de copiar archivos, para que
  ; el instalador nunca falle con "Failed to uninstall old application files" cuando
  ; alguien lo corre a mano mientras la app sigue abierta.
  ;
  ; En un auto-update la app YA se esta cerrando sola de forma limpia (guarda la BD,
  ; suelta los puertos) antes de lanzar este instalador — un taskkill /F inmediato
  ; puede interrumpir ese cierre a medio camino y dejar el .exe bloqueado un
  ; instante mas en Windows, haciendo fallar la copia de archivos silenciosa (sin
  ; mostrar error, por eso la app se cerraba y ya no volvia a abrir). Se le da un
  ; momento a que cierre sola primero, y mas tiempo despues del kill para que
  ; Windows libere los handles del archivo.
  Sleep 1500
  nsExec::Exec 'taskkill /F /IM "D-CLOCK.exe" /T'
  Pop $R0
  Sleep 1500
!macroend
