/* ============================================================
   file-types.js — the one table of file types and their icons.
   Spec: files.html. Every surface that names a file asks this table (the product through its
   shared FileTypeIcon); a second table is refused by scripts/check-file-type-icons.mjs.

   The drawing: a Lift sheet, open at the bottom, that stands on its label. The label is drawn
   with the same pen as the sheet, never set in a font and never a vendor's logo. The colour is
   the format's known one and comes from file-types.css: a pen that is readable as text, and a
   brighter fill for the sheet, which is where a yellow can be yellow on white.
   ============================================================ */
(function (root) {
  "use strict";
  const words = (cell) => (cell ? cell.split(" ") : []);
  const typeFrom = (cells) => ({
    ...cells,
    endings: words(cells.endings),
    names: words(cells.names),
  });
  // Letters on a 5 x 7 box, one pen stroke each where the letter allows it.
  const LETTERS = {
    A: "M0 7L2.5 0L5 7M1 4.6H4",
    B: "M0 0V7H3A1.8 1.8 0 0 0 3 3.4H0M0 0H2.7A1.7 1.7 0 0 1 2.7 3.4",
    C: "M5 1.4A2.6 2.6 0 0 0 0 2.6V4.4A2.6 2.6 0 0 0 5 5.6",
    D: "M0 0V7H2A3 3 0 0 0 5 4V3A3 3 0 0 0 2 0Z",
    E: "M4.7 0H0V7H4.7M0 3.5H4",
    F: "M5 0H0V7M0 3.5H4",
    G: "M4.9 1.4A2.6 2.6 0 0 0 0 2.6V4.4A2.6 2.6 0 0 0 5 4.6V3.8H3",
    H: "M0 0V7M5 0V7M0 3.5H5",
    I: "M2.5 0V7",
    J: "M4.2 0V4.9A2.1 2.1 0 0 1 0 4.9",
    K: "M0 0V7M4.8 0L0 4.2M1.8 2.8L5 7",
    L: "M0 0V7H4.5",
    M: "M0 7V0L2.5 4L5 0V7",
    N: "M0 7V0L5 7V0",
    O: "M2.5 0A2.5 2.5 0 0 1 5 2.5V4.5A2.5 2.5 0 0 1 0 4.5V2.5A2.5 2.5 0 0 1 2.5 0",
    P: "M0 7V0H3A2 2 0 0 1 3 4H0",
    Q: "M2.5 0A2.5 2.5 0 0 1 5 2.5V4.5A2.5 2.5 0 0 1 0 4.5V2.5A2.5 2.5 0 0 1 2.5 0M3.2 5L5 7",
    R: "M0 7V0H3A2 2 0 0 1 3 4H0M2.6 4L5 7",
    S: "M4.8 1.3C4.3 0.4 3.5 0 2.5 0C1 0 0.2 0.8 0.2 1.8C0.2 4.2 4.9 2.9 4.9 5.2C4.9 6.3 4 7 2.5 7C1.5 7 0.6 6.6 0 5.7",
    T: "M0 0H5M2.5 0V7",
    U: "M0 0V4.5A2.5 2.5 0 0 0 5 4.5V0",
    V: "M0 0L2.5 7L5 0",
    W: "M0 0L1.2 7L2.5 2.6L3.8 7L5 0",
    X: "M0 0L5 7M5 0L0 7",
    Y: "M0 0L2.5 3.4L5 0M2.5 3.4V7",
    Z: "M0 0H5L0 7H5",
    "+": "M2.5 1.4V5.8M0.3 3.6H4.7",
  };

  // Signs for formats that a sign tells faster than letters. Drawn in the label's own band,
  // x 1.2 to 22.8 and y 13.5 to 21.5 of the 24-unit field.
  const SIGNS = {
    braces:
      "M8 13.5C6 13.5 6.8 17.5 4.6 17.5C6.8 17.5 6 21.5 8 21.5M16 13.5C18 13.5 17.2 17.5 19.4 17.5C17.2 17.5 18 21.5 16 21.5M10.6 17.5H10.7M13.4 17.5H13.5",
    tags: "M7 13.8L3 17.5L7 21.2M17 13.8L21 17.5L17 21.2M13.4 13.5L10.6 21.5",
    prompt: "M5 13.8L9 17.5L5 21.2M12 21.2H18.5",
    picture: "M3 21.5L8.5 15.500L12.5 19.500L15 17L20.5 21.5M17.2 13.500H17.3",
    wave: "M4 16.500V18.500M8 14.500V20.500M12 13.500V21.500M16 15V20M20 16.500V18.5",
    play: "M9 13.500V21.500L16.5 17.500Z",
    sliders: "M4 15H11M15.5 15H20M4 20H7M11.5 20H20M13.2 13.500V16.500M9.2 18.500V21.5",
    lock: "M6.5 16.500H17.500V21.500H6.500ZM9 16.500V15A3 3 0 0 1 15 15V16.5",
    boxes:
      "M3 18H8.500V21.500H3ZM9.5 18H15V21.500H9.500ZM16 18H21.500V21.500H16ZM9.5 13.500H15V17H9.500Z",
    mail: "M4 14H20V21.500H4ZM4.5 14.500L12 18.500L19.5 14.5",
    key: "M4 17.5A2.6 2.6 0 0 1 9.2 17.5A2.6 2.6 0 0 1 4 17.5M9.2 17.5H20V20.5M16 17.5V19.8",
    steps: "M4 15L5.5 16.5L8.5 13.5M12 15H20M4 20.5L5.5 22L8.5 19M12 20.5H20",
    book: "M12 15.5C10 13.6 7 13.4 3.5 13.8V20.6C7 20.2 10 20.4 12 22C14 20.4 17 20.2 20.5 20.6V13.8C17 13.4 14 13.6 12 15.5V22",
    lines: "M5 13.500H19M5 17.500H19M5 21.500H13",
  };

  /* key, label or sign, colour, English and German name, endings, whole file names.
     One type a line, a line with # opens a group. A label, an ending and a file name belong to one type only; the generator
     refuses a second one. The endings cover everything Keiko accepts, reads or shows in the file
     tree, and what customers of regulated engineering keep beside it.

     An ending that means two things is decided here once, and files.html says so:
       .m    MATLAB and Objective-C use it equally, so the name says both; .mm is Objective-C
       .pl   Perl, not Prolog            .r    R, not REBOL
       .cls  Visual Basic, not LaTeX or Apex
       .prc  SQL procedure, as the Oracle tools write it; a JCL procedure ends in .proc
       .key  key, not Keynote            .ts   TypeScript, not a video stream
       .dot  Word template, not Graphviz (.gv)
       .v    Verilog                     .st   PLC program (structured text)
       .s    Assembler                   .map  source map, which is JSON */
  const GROUPS = [];
  const TYPES = `
    # Documents and office | Dokumente und Büro
    pdf | PDF | red | PDF document | PDF-Dokument | pdf
    word | DOC | word | Text document | Textdokument | doc docx docm dot dotx dotm odt ott rtf pages
    sheet | XLS | green | Spreadsheet | Tabelle | xls xlsx xlsm xlsb xlt xltx xltm ods ots numbers
    csv | CSV | green | Table as text | Tabelle als Text | csv tsv tab psv
    slides | PPT | orange | Presentation | Präsentation | ppt pptx pptm pps ppsx pot potx odp otp
    text | lines | slate | Text | Text | txt text log rst adoc asciidoc org | readme license licence notice authors copying changelog contributing codeowners
    markdown | MD | slate | Markdown | Markdown | md markdown mdx
    tex | TEX | green | LaTeX | LaTeX | tex ltx sty bib
    book | book | brown | E-book | E-Book | epub mobi azw azw3 fb2
    mail | mail | slate | E-mail | E-Mail | eml msg mbox pst ost
    calendar | ICS | red | Calendar entry | Kalendereintrag | ics ical
    contact | VCF | slate | Contact | Kontakt | vcf
    note | ONE | violet | OneNote notebook | OneNote-Notizbuch | one onetoc2
    plan | MPP | green | Project plan | Projektplan | mpp mpt
    report | PBI | yellow | Power BI report | Power-BI-Bericht | pbix pbit
    # Pictures, sound, archives | Bilder, Ton, Archive
    image | picture | violet | Image | Bild | png jpg jpeg jfif gif webp bmp tif tiff heic heif avif ico
    svg | SVG | amber | Vector image | Vektorbild | svg
    audio | wave | pink | Audio | Audio | mp3 wav flac ogg oga m4a aac opus aiff wma amr
    video | play | pink | Video | Video | mp4 mov mkv avi webm m4v wmv mpg mpeg
    design | ART | pink | Design file | Gestaltungsdatei | psd ai eps indd sketch fig xd
    font | ABC | violet | Font | Schriftart | ttf otf ttc woff woff2 eot
    archive | ZIP | brown | Archive | Archiv | zip tar gz tgz bz2 tbz2 xz txz zst lz4 7z rar cab iso jar war ear aar whl nupkg
    # Web | Web
    javascript | JS | yellow | JavaScript | JavaScript | js mjs cjs
    typescript | TS | blue | TypeScript | TypeScript | ts mts cts
    jsx | JSX | yellow | JavaScript with React | JavaScript mit React | jsx
    tsx | TSX | blue | TypeScript with React | TypeScript mit React | tsx
    vue | VUE | green | Vue component | Vue-Komponente | vue
    svelte | SV | orange | Svelte component | Svelte-Komponente | svelte
    html | tags | orange | HTML | HTML | html htm shtml shtm xhtml xht
    css | CSS | violet | Stylesheet | Stylesheet | css scss sass less styl
    template | TPL | slate | Template | Vorlage | tpl tmpl hbs mustache ejs ftl vm twig liquid j2 jinja jinja2
    jsp | JSP | brown | Java server page | Java-Serverseite | jsp jspx jspf tag
    asp | ASP | violet | ASP.NET page | ASP.NET-Seite | asp aspx ascx cshtml vbhtml razor
    # Languages | Sprachen
    python | PY | blue | Python | Python | py pyi pyw pyx
    notebook | NB | orange | Notebook | Notebook | ipynb
    java | JAVA | brown | Java | Java | java
    kotlin | KT | violet | Kotlin | Kotlin | kt kts
    groovy | GR | cyan | Gradle, Groovy | Gradle, Groovy | gradle groovy gvy gy
    scala | SC | red | Scala | Scala | scala sc sbt
    clojure | CLJ | green | Clojure | Clojure | clj cljs cljc edn
    go | GO | cyan | Go | Go | go | go.mod go.sum go.work
    rust | RS | brown | Rust | Rust | rs
    zig | ZIG | amber | Zig | Zig | zig
    ruby | RB | red | Ruby | Ruby | rb rake ru erb gemspec | gemfile rakefile vagrantfile podfile fastfile
    php | PHP | violet | PHP | PHP | php phtml
    swift | SW | orange | Swift | Swift | swift
    objectivec | OBJ | blue | Objective-C | Objective-C | mm
    dart | DART | cyan | Dart | Dart | dart
    c | C | blue | C | C | c h
    cpp | C++ | blue | C++ | C++ | cc cpp cxx hh hpp hxx ipp inl tpp ino
    csharp | CS | violet | C# | C# | cs csx
    fsharp | FS | cyan | F# | F# | fs fsx fsi
    basic | VB | violet | Visual Basic | Visual Basic | vb vbs vba bas cls frm
    delphi | PAS | red | Delphi, Pascal | Delphi, Pascal | pas dpr dpk dfm lpr
    r | R | blue | R | R | r rmd qmd rds rdata
    julia | JL | violet | Julia | Julia | jl
    mfile | M | orange | MATLAB or Objective-C | MATLAB oder Objective-C | m
    matlab | MAT | orange | MATLAB, Simulink | MATLAB, Simulink | mlx mat slx mdl
    sas | SAS | blue | SAS | SAS | sas sas7bdat xpt
    lua | LUA | word | Lua | Lua | lua
    perl | PL | blue | Perl | Perl | pl pm
    tcl | TCL | amber | Tcl | Tcl | tcl
    haskell | HS | violet | Haskell | Haskell | hs lhs
    elixir | EX | violet | Elixir | Elixir | ex exs
    erlang | ERL | red | Erlang | Erlang | erl hrl
    ada | ADA | green | Ada | Ada | adb ads
    fortran | FOR | violet | Fortran | Fortran | f for f77 f90 f95 f03 f08
    solidity | SOL | slate | Solidity | Solidity | sol
    # Mainframe and business systems | Großrechner und Geschäftssysteme
    cobol | CBL | word | COBOL | COBOL | cbl cob cobol cpy copybook
    jcl | JCL | slate | Job control (JCL) | Jobsteuerung (JCL) | jcl proc
    pli | PLI | cyan | PL/I | PL/I | pli pl1
    assembler | ASM | brown | Assembler | Assembler | asm s hlasm mlc nasm
    rexx | REX | green | REXX | REXX | rexx rex
    rpg | RPG | word | RPG | RPG | rpg rpgle sqlrpgle rpgleinc
    cl | CL | word | Control language (CL) | Steuersprache (CL) | clle clp
    abap | ABAP | cyan | ABAP | ABAP | abap acds
    natural | NAT | green | Natural | Natural | nsp nsn nsl nsa nsg nsm nsc nss nsh nsd
    easytrieve | EZT | slate | Easytrieve | Easytrieve | ezt
    # Scripts | Skripte
    shell | prompt | green | Shell script | Shell-Skript | sh bash zsh ksh csh fish awk sed
    powershell | PS | blue | PowerShell | PowerShell | ps1 psm1 psd1
    batch | BAT | slate | Batch file | Batch-Datei | bat cmd
    # Data and interfaces | Daten und Schnittstellen
    json | braces | amber | JSON | JSON | json jsonl ndjson json5 jsonc geojson har webmanifest map
    xml | XML | slate | XML | XML | xml xsd xsl xslt pom wsdl arxml plist xaml resx csproj fsproj vbproj vcxproj props targets nuspec
    yaml | YML | pink | YAML | YAML | yml yaml
    sql | SQL | cyan | SQL | SQL | sql ddl dml plsql pks pkb pck prc fnc trg hql
    database | DB | cyan | Database | Datenbank | db db3 sqlite sqlite3 mdb accdb dbf dump
    graphql | GQL | pink | GraphQL | GraphQL | graphql gql
    protobuf | PB | green | Protobuf | Protobuf | proto
    avro | AVRO | red | Avro | Avro | avro avsc avdl
    parquet | PQ | blue | Parquet | Parquet | parquet
    data | DAT | slate | Data file | Datendatei | dat orc arrow feather h5 hdf5 npy npz pkl pickle
    # Models and engineering | Modelle und Technik
    process | BPM | amber | Process model | Prozessmodell | bpmn dmn cmmn
    diagram | DIA | orange | Diagram | Diagramm | drawio dio puml plantuml mmd mermaid gv
    visio | VSD | word | Visio drawing | Visio-Zeichnung | vsd vsdx vsdm vss vssx vst vstx
    cad | CAD | orange | Technical drawing | Technische Zeichnung | dwg dxf step stp iges igs stl
    requirements | REQ | cyan | Requirements (ReqIF) | Anforderungen (ReqIF) | reqif reqifz
    hardware | HDL | green | Hardware description | Hardwarebeschreibung | vhd vhdl v sv svh
    plc | PLC | cyan | PLC program | SPS-Programm | st scl awl
    bus | CAN | cyan | Vehicle bus data | Fahrzeugbus-Daten | dbc ldf kcd a2l odx
    # Build, delivery, settings | Bauen, Ausliefern, Einstellungen
    gherkin | steps | green | Test scenario | Testszenario | feature robot
    container | boxes | blue | Container | Container | dockerignore | dockerfile containerfile docker-compose.yml docker-compose.yaml compose.yml compose.yaml
    pipeline | CI | blue | Build pipeline | Build-Pipeline | jenkinsfile | jenkinsfile .gitlab-ci.yml azure-pipelines.yml bitbucket-pipelines.yml .travis.yml
    build | MK | brown | Build file | Build-Datei | mk mak cmake ninja bzl bazel | makefile gnumakefile cmakelists.txt meson.build build workspace
    terraform | TF | violet | Terraform | Terraform | tf tfvars tofu hcl
    git | GIT | orange | Git settings | Git-Einstellungen | gitignore gitattributes gitmodules gitkeep gitconfig
    patch | DIFF | green | Changes (patch) | Änderungen (Patch) | diff patch
    env | ENV | yellow | Environment values | Umgebungswerte | env | .env
    config | sliders | slate | Settings file | Einstellungsdatei | toml ini cfg conf cnf config properties reg sln slnx editorconfig npmrc npmignore nvmrc yarnrc prettierrc prettierignore eslintrc eslintignore stylelintrc babelrc browserslistrc tool-versions ruby-version python-version node-version | procfile pipfile
    lock | lock | slate | Lock file | Sperrdatei | lock lockb | package-lock.json npm-shrinkwrap.json pnpm-lock.yaml
    certificate | key | amber | Certificate or key | Zertifikat oder Schlüssel | pem crt cer der csr key p12 pfx p7b p7c p7m p7s jks keystore gpg asc
    binary | BIN | slate | Program | Programm | exe dll bin so dylib msi msix appx dmg pkg deb rpm apk ipa wasm class pyc o obj lib a
  `
    .trim()
    .split("\n")
    .map((row) => row.split("|").map((cell) => cell.trim()))
    .flatMap(([key, mark, tone, en, de, endings, names]) => {
      if (key.startsWith("# ")) {
        GROUPS.push({ en: key.slice(2), de: mark, types: [] });
        return [];
      }
      const type = typeFrom({ key, mark, tone, en, de, endings, names });
      GROUPS.at(-1).types.push(type);
      return [type];
    });
  // A quiet whole sheet: Keiko knows the file, not its format.
  const OTHER = {
    key: "other",
    mark: "",
    tone: "slate",
    en: "File",
    de: "Datei",
    endings: [],
    names: [],
  };

  const byName = new Map();
  const byEnding = new Map();
  for (const type of TYPES) {
    for (const name of type.names) byName.set(name, type);
    for (const ending of type.endings) byEnding.set(ending, type);
  }

  /** The type of a file name or path. The whole name wins over the ending. */
  function typeOf(path) {
    const name = String(path).split(/[\\/]/u).pop().toLowerCase();
    if (byName.has(name)) return byName.get(name);
    if (name.startsWith(".env.")) return byName.get(".env");
    if (name.startsWith("dockerfile.")) return byName.get("dockerfile");
    const dot = name.lastIndexOf(".");
    return (dot < 0 ? undefined : byEnding.get(name.slice(dot + 1))) ?? OTHER;
  }

  const SHEET = "M5 10V4.5A2.5 2.5 0 0 1 7.5 2H13L19 8V10M13 2V6A2 2 0 0 0 15 8H19";
  const WHOLE =
    "M9.5 2H13L19 8V19.5A2.5 2.5 0 0 1 16.5 22H7.5A2.5 2.5 0 0 1 5 19.5V4.5A2.5 2.5 0 0 1 6.8 2.1M13 2V6A2 2 0 0 0 15 8H19";
  const BAND = { x: 1.2, y: 13.5, width: 21.6, height: 8, widest: 6.2 };
  const GAPS = { 1: 0, 2: 2.6, 3: 2.4, 4: 1.9 };

  // The label's letters, each with its own place, so the pen keeps one width in every letter.
  function letters(word) {
    const gap = GAPS[word.length];
    const units = [...word].reduce((sum, letter) => sum + share(letter), 0);
    const room = (BAND.width - gap * (word.length - 1)) / units;
    const width = Math.min(room, BAND.widest);
    let x = BAND.x + (BAND.width - width * units - gap * (word.length - 1)) / 2;
    return [...word].map((letter) => {
      const own = width * share(letter);
      const placed = { d: LETTERS[letter], x: letter === "I" ? x - (width - own) / 2 : x };
      x += own + gap;
      return { ...placed, sx: width / 5, sy: BAND.height / 7 };
    });
  }

  // An I is one stroke; given a full letter's room it would tear the word apart.
  function share(letter) {
    return letter === "I" ? 0.2 : 1;
  }

  // The fill lies under the pen: the upper sheet of a labelled type, the whole sheet otherwise.
  const SHEET_FILL = "M5 11.5V4.5A2.5 2.5 0 0 1 7.5 2H13L19 8V11.5Z";
  const WHOLE_FILL =
    "M7.5 2H13L19 8V19.5A2.5 2.5 0 0 1 16.5 22H7.5A2.5 2.5 0 0 1 5 19.5V4.5A2.5 2.5 0 0 1 7.5 2Z";

  function fill(type) {
    return type.mark === "" ? WHOLE_FILL : SHEET_FILL;
  }

  /** Whether every letter of a type's label, or its sign, has a drawing. */
  function isDrawn({ mark }) {
    return SIGNS[mark] !== undefined || [...mark].every((letter) => LETTERS[letter] !== undefined);
  }

  /** The strokes of a type: plain paths, with every letter already placed. */
  function strokes(type) {
    if (type.mark === "") return [WHOLE];
    if (SIGNS[type.mark] !== undefined) return [SHEET, SIGNS[type.mark]];
    return [SHEET, ...letters(type.mark).map(place)];
  }

  // Scales a letter's coordinates instead of the element: a scaled element would scale the pen.
  function place({ d, x, sx, sy }) {
    const at = (value) => Number(value.toFixed(2));
    return d.replace(/([MLHVCAZ])([^MLHVCAZ]*)/gu, (_, command, rest) => {
      const n = (rest.match(/-?\d*\.?\d+/gu) ?? []).map(Number);
      if (command === "H") return `H${at(x + n[0] * sx)}`;
      if (command === "V") return `V${at(BAND.y + n[0] * sy)}`;
      if (command === "A") {
        return `A${at(n[0] * sx)} ${at(n[1] * sy)} ${n[2]} ${n[3]} ${n[4]} ${at(x + n[5] * sx)} ${at(BAND.y + n[6] * sy)}`;
      }
      return command + n.map((v, i) => at(i % 2 === 0 ? x + v * sx : BAND.y + v * sy)).join(" ");
    });
  }

  function svg(type, size) {
    const paths = strokes(type).map(
      (d, i) => `<path d="${d}" stroke-width="${i === 0 ? 1.6 : 1.8}"/>`,
    );
    return `<svg class="ft" style="--ft:var(--ft-${type.tone});--ft-fill:var(--ft-${type.tone}-fill)" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="ft-fill" d="${fill(type)}" stroke="none"/>${paths.join("")}</svg>`;
  }

  root.KeikoFileTypes = { TYPES, GROUPS, OTHER, typeOf, isDrawn, strokes, fill, svg };
  if (typeof document === "undefined") return;
  const paint = () => {
    for (const node of document.querySelectorAll("[data-file]")) {
      node.innerHTML = svg(typeOf(node.dataset.file), Number(node.dataset.size ?? 16));
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", paint);
  else paint();
})(typeof window === "undefined" ? globalThis : window);
