export const mcpFeedbackMessages = {
  en: {
    title: "Keiko connected the local MCP server",
    body: "Keiko’s Windows helper is unavailable. When you disconnect, Keiko stops the processes it can identify. Other processes may keep running.",
    close: "Close notice",
    saved: "Server saved. Keiko couldn’t connect.",
    failed: "Keiko couldn’t connect to the MCP server",
    problems: {
      MCP_CONNECTION_TIMEOUT:
        "The server didn’t answer in time. Check that it’s running, then select Check connection.",
      MCP_CONNECTION_BACKOFF:
        "Keiko paused retries after several failed attempts. Wait a moment, then select Check connection.",
      MCP_LOCAL_NOT_ADMITTED:
        "Keiko couldn’t verify the local startup settings. Check the program and folder, then verify the Keiko installation.",
      MCP_LOCAL_START_FAILED:
        "Windows couldn’t start the local program. Check the program location and whether you can run it, then select Check connection.",
      MCP_LOCAL_HANDSHAKE_FAILED:
        "The local program didn’t complete MCP setup. Check its arguments and environment variables, then select Check connection.",
      MCP_REMOTE_CONNECTION_FAILED:
        "The remote server didn’t complete MCP setup. Check its address and sign-in details, then select Check connection.",
    },
  },
  de: {
    title: "Keiko hat den lokalen MCP-Server verbunden",
    body: "Das Windows-Hilfsprogramm von Keiko ist nicht verfügbar. Beim Trennen beendet Keiko die Prozesse, die es dem Server sicher zuordnen kann. Andere Prozesse können weiterlaufen.",
    close: "Hinweis schließen",
    saved: "Server gespeichert. Keiko konnte keine Verbindung herstellen.",
    failed: "Keiko konnte den MCP-Server nicht verbinden",
    problems: {
      MCP_CONNECTION_TIMEOUT:
        "Der Server hat nicht rechtzeitig geantwortet. Prüfe, ob er läuft, und wähle dann „Verbindung prüfen“.",
      MCP_CONNECTION_BACKOFF:
        "Nach mehreren Fehlversuchen pausiert Keiko die Verbindung. Warte kurz und wähle dann „Verbindung prüfen“.",
      MCP_LOCAL_NOT_ADMITTED:
        "Keiko konnte die lokalen Startbedingungen nicht bestätigen. Prüfe das Programm, den Ordner und die Keiko-Installation.",
      MCP_LOCAL_START_FAILED:
        "Windows konnte das lokale Programm nicht starten. Prüfe, wo es liegt und ob du es ausführen darfst. Wähle dann „Verbindung prüfen“.",
      MCP_LOCAL_HANDSHAKE_FAILED:
        "Das lokale Programm hat die MCP-Einrichtung nicht abgeschlossen. Prüfe seine Argumente und Umgebungsvariablen und wähle dann „Verbindung prüfen“.",
      MCP_REMOTE_CONNECTION_FAILED:
        "Der entfernte Server hat die MCP-Einrichtung nicht abgeschlossen. Prüfe Adresse und Anmeldedaten und wähle dann „Verbindung prüfen“.",
    },
  },
} as const;
