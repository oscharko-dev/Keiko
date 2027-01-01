const MCP_FEEDBACK_EN_MESSAGES = {
  title: "Keiko’s Windows helper is unavailable",
  body: "The local MCP server runs with your permissions. Keiko still checks tool approvals and stops the server processes it can identify.",
  more: "How Keiko stops local servers",
  details:
    "Keiko checks when each process started and which program started it. If the check fails, a child process may keep running after you disconnect. You can check it in Task Manager.",
  close: "Close notice",
  saved: "Server saved. Keiko couldn’t connect.",
  failed: "Keiko couldn’t connect to the MCP server",
  problems: {
    MCP_CONNECTION_FAILED:
      "Keiko couldn’t complete the connection check. Review the server settings, then select Check connection.",
    MCP_CONNECTION_TIMEOUT:
      "The server didn’t answer in time. Check that it’s running, then select Check connection.",
    MCP_CONNECTION_BACKOFF:
      "Keiko paused retries after several failed attempts. Wait a moment, then select Check connection.",
    MCP_LOCAL_NOT_ADMITTED:
      "Keiko couldn’t verify the local startup settings. Check the program and folder, then verify the Keiko installation.",
    MCP_LOCAL_START_FAILED:
      "Keiko couldn’t start the local program. Check the program location and whether you can run it, then select Check connection.",
    MCP_LOCAL_HANDSHAKE_FAILED:
      "The program closed or didn’t finish MCP setup. Check its location, permission to run, arguments and environment variables, then select Check connection.",
    MCP_REMOTE_CONNECTION_FAILED:
      "The remote server didn’t complete MCP setup. Check its address and sign-in details, then select Check connection.",
  },
} as const;

const MCP_FEEDBACK_DE_MESSAGES = {
  title: "Das Windows-Hilfsprogramm von Keiko ist nicht verfügbar",
  body: "Der lokale MCP-Server läuft mit deinen Rechten. Keiko prüft weiter die Freigaben für Tools und beendet die Prozesse, die es dem Server sicher zuordnen kann.",
  more: "Wie Keiko lokale Server beendet",
  details:
    "Keiko prüft für jeden Prozess die Startzeit und das Programm, das ihn gestartet hat. Lässt sich die Zuordnung nicht bestätigen, können untergeordnete Prozesse nach dem Trennen weiterlaufen. Du kannst sie im Task-Manager prüfen.",
  close: "Hinweis schließen",
  saved: "Server gespeichert. Keiko konnte keine Verbindung herstellen.",
  failed: "Keiko konnte den MCP-Server nicht verbinden",
  problems: {
    MCP_CONNECTION_FAILED:
      "Keiko konnte die Verbindung nicht prüfen. Prüfe die Servereinstellungen und wähle dann „Verbindung prüfen“.",
    MCP_CONNECTION_TIMEOUT:
      "Der Server hat nicht rechtzeitig geantwortet. Prüfe, ob er läuft, und wähle dann „Verbindung prüfen“.",
    MCP_CONNECTION_BACKOFF:
      "Nach mehreren Fehlversuchen pausiert Keiko die Verbindung. Warte kurz und wähle dann „Verbindung prüfen“.",
    MCP_LOCAL_NOT_ADMITTED:
      "Keiko konnte die lokalen Startbedingungen nicht bestätigen. Prüfe das Programm, den Ordner und die Keiko-Installation.",
    MCP_LOCAL_START_FAILED:
      "Keiko konnte das lokale Programm nicht starten. Prüfe, wo es liegt und ob du es ausführen darfst. Wähle dann „Verbindung prüfen“.",
    MCP_LOCAL_HANDSHAKE_FAILED:
      "Das Programm wurde beendet oder hat die MCP-Einrichtung nicht abgeschlossen. Prüfe den Pfad, die Ausführungsrechte, die Argumente und die Umgebungsvariablen und wähle dann „Verbindung prüfen“.",
    MCP_REMOTE_CONNECTION_FAILED:
      "Der entfernte Server hat die MCP-Einrichtung nicht abgeschlossen. Prüfe Adresse und Anmeldedaten und wähle dann „Verbindung prüfen“.",
  },
} as const;

export const mcpFeedbackMessages = {
  en: MCP_FEEDBACK_EN_MESSAGES,
  de: MCP_FEEDBACK_DE_MESSAGES,
} as const;
