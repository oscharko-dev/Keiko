// The Java source Keiko runs to work out what a Maven project needs, with Maven's own model builder
// (#4931). The builder reads parents, properties, profiles and imports as data: it loads no extension
// and runs no plugin. The program writes one flat pom per module that holds coordinates only, so the
// fetch that follows cannot inherit anything that would run on this machine. Shipped as source, not
// as a jar: the JDK compiles it in memory (Java 11+).
//
// Arguments: <project root> <local repository> <output folder>. Exit 0 when every flat pom is
// written; 3 after `NEED g:a:v` lines for parent or imported poms not yet fetched; 2 after `FAIL`.

export const MAVEN_MODEL_PROGRAM = String.raw`
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.regex.Pattern;
import org.apache.maven.model.*;
import org.apache.maven.model.building.*;
import org.apache.maven.model.io.xpp3.*;
import org.apache.maven.model.profile.activation.*;
import org.codehaus.plexus.util.xml.Xpp3Dom;
import org.apache.maven.model.resolution.*;

public class KeikoMavenModel {
  static final int MAX_MODULES = 200;
  static final int MAX_DEPTH = 20;
  static final long MAX_POM_BYTES = 1L << 20;
  static final Pattern NAME = Pattern.compile("[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}");
  static Path root;
  static Path repo;
  static final Map<String, Path> workspace = new LinkedHashMap<>();
  static final Set<String> missing = new LinkedHashSet<>();

  public static void main(String[] args) {
    try {
      root = Paths.get(args[0]).toRealPath();
      repo = Paths.get(args[1]);
      scan(root.resolve("pom.xml"), 0);
      List<Model> models = new ArrayList<>();
      Set<String> own = new HashSet<>(workspace.keySet());
      for (Path pom : new LinkedHashSet<>(workspace.values())) {
        try { models.add(build(pom)); }
        catch (ModelBuildingException e) { if (missing.isEmpty()) throw e; }
      }
      if (!missing.isEmpty()) {
        for (String gav : missing) System.out.println("NEED " + gav);
        System.exit(3);
      }
      int index = 0;
      // A version such as the revision property is only known once the model is built.
      for (Model model : models) own.add(model.getGroupId() + ":" + model.getArtifactId() + ":" + model.getVersion());
      for (Model model : models) {
        write(model, own, Paths.get(args[2], "module-" + index++ + ".xml"));
        annotationProcessors(model, own);
      }
      System.exit(0);
    } catch (Refused e) {
      System.out.println("FAIL " + e.getMessage());
      System.exit(2);
    } catch (Exception e) {
      System.out.println("FAIL the project model cannot be read: " + String.valueOf(e.getMessage()).split("\n")[0]);
      System.exit(2);
    }
  }

  static class Refused extends RuntimeException { Refused(String m) { super(m); } }

  // A pom of the project is a plain file inside it: no link on the way, not too large.
  static Path inside(Path candidate) throws IOException {
    Path normal = candidate.toAbsolutePath().normalize();
    if (!Files.isRegularFile(normal)) return null;
    if (!normal.startsWith(root) || !normal.toRealPath().equals(normal))
      throw new Refused("a pom of the project is a link or lies outside it");
    if (Files.size(normal) > MAX_POM_BYTES) throw new Refused("a pom of the project is too large");
    return normal;
  }

  static Model raw(Path pom) throws Exception {
    try (InputStream in = Files.newInputStream(pom)) { return new MavenXpp3Reader().read(in); }
  }

  static void scan(Path candidate, int depth) throws Exception {
    Path pom = inside(candidate);
    if (pom == null || workspace.containsValue(pom)) return;
    if (depth > MAX_DEPTH || workspace.size() >= MAX_MODULES) throw new Refused("the project has too many modules");
    Model model = raw(pom);
    Parent parent = model.getParent();
    String group = model.getGroupId() != null ? model.getGroupId() : parent == null ? "" : parent.getGroupId();
    String version = model.getVersion() != null ? model.getVersion() : parent == null ? "" : parent.getVersion();
    workspace.put(group + ":" + model.getArtifactId() + ":" + version, pom);
    if (parent != null && !parent.getRelativePath().isEmpty()) {
      Path up = pom.getParent().resolve(parent.getRelativePath()).normalize();
      if (Files.isDirectory(up)) up = up.resolve("pom.xml");
      if (up.startsWith(root)) scan(up, depth + 1);
    }
    List<String> modules = new ArrayList<>(model.getModules());
    for (Profile profile : model.getProfiles()) modules.addAll(profile.getModules());
    for (String module : modules) {
      Path child = pom.getParent().resolve(module);
      scan(Files.isDirectory(child) ? child.resolve("pom.xml") : child, depth + 1);
    }
  }

  static String checked(String value, String what) {
    if (value == null || !NAME.matcher(value).matches() || value.contains(".."))
      throw new Refused("the project names " + what + " that is not a plain name or version");
    return value;
  }

  static ModelSource source(String group, String artifact, String version) throws UnresolvableModelException {
    Path own = workspace.get(group + ":" + artifact + ":" + version);
    // A pom of the project is found by what it says, also a version such as the revision property.
    String g = own != null ? group : checked(group, "a group");
    String a = own != null ? artifact : checked(artifact, "an artifact");
    String v = own != null ? version : checked(version, "a version");
    Path pom = own != null ? own : repo.resolve(g.replace('.', '/')).resolve(a).resolve(v).resolve(a + "-" + v + ".pom");
    try {
      if (!Files.isRegularFile(pom)) {
        missing.add(g + ":" + a + ":" + v);
        throw new UnresolvableModelException("not fetched yet", g, a, v);
      }
      if (Files.size(pom) > MAX_POM_BYTES) throw new Refused("a parent pom is too large");
      // A text source has no file: the builder follows no relative path of its own.
      return new StringModelSource(new String(Files.readAllBytes(pom), "UTF-8"), g + ":" + a + ":" + v);
    } catch (IOException e) {
      throw new UnresolvableModelException(e.getMessage(), g, a, v);
    }
  }

  static final class Resolver implements ModelResolver {
    public ModelSource resolveModel(String g, String a, String v) throws UnresolvableModelException { return source(g, a, v); }
    public ModelSource resolveModel(Parent p) throws UnresolvableModelException { return source(p.getGroupId(), p.getArtifactId(), p.getVersion()); }
    public ModelSource resolveModel(Dependency d) throws UnresolvableModelException { return source(d.getGroupId(), d.getArtifactId(), d.getVersion()); }
    public void addRepository(Repository r) {}
    public void addRepository(Repository r, boolean replace) {}
    public ModelResolver newCopy() { return this; }
  }

  static Model build(Path pom) throws Exception {
    DefaultModelBuildingRequest request = new DefaultModelBuildingRequest();
    request.setModelSource(new StringModelSource(new String(Files.readAllBytes(pom), "UTF-8"), "project"));
    request.setModelResolver(new Resolver());
    request.setValidationLevel(ModelBuildingRequest.VALIDATION_LEVEL_MINIMAL);
    request.setProcessPlugins(true);
    Properties system = new Properties();
    for (String key : System.getProperties().stringPropertyNames())
      if (key.startsWith("java.") || key.startsWith("os.")) system.setProperty(key, System.getProperty(key));
    request.setSystemProperties(system);
    return new DefaultModelBuilderFactory() {
      // A profile that asks whether a file exists could probe this machine: it is never activated.
      @Override protected ProfileActivator[] newProfileActivators() {
        return new ProfileActivator[] { new JdkVersionProfileActivator(), new OperatingSystemProfileActivator(), new PropertyProfileActivator() };
      }
    }.newInstance().build(request).getEffectiveModel();
  }

  // javac loads these while the test compiles, in the sandbox; the fetch only downloads them.
  static void annotationProcessors(Model model, Set<String> own) {
    if (model.getBuild() == null) return;
    for (Plugin plugin : model.getBuild().getPlugins()) {
      if (!"maven-compiler-plugin".equals(plugin.getArtifactId())) continue;
      List<Object> configurations = new ArrayList<>();
      configurations.add(plugin.getConfiguration());
      for (PluginExecution execution : plugin.getExecutions()) configurations.add(execution.getConfiguration());
      for (Object each : configurations) processors(model, own, (Xpp3Dom) each);
    }
  }

  static void processors(Model model, Set<String> own, Xpp3Dom configuration) {
      Xpp3Dom paths = configuration == null ? null : configuration.getChild("annotationProcessorPaths");
      if (paths == null) return;
      for (Xpp3Dom path : paths.getChildren()) {
        String group = value(path, "groupId"), artifact = value(path, "artifactId"), version = value(path, "version");
        if (version == null && model.getDependencyManagement() != null)
          for (Dependency d : model.getDependencyManagement().getDependencies())
            if (d.getGroupId().equals(group) && d.getArtifactId().equals(artifact)) version = d.getVersion();
        if (own.contains(group + ":" + artifact + ":" + version)) continue;
        System.out.println("GET " + checked(group, "a group") + ":" + checked(artifact, "an artifact") + ":" + checked(version, "a version"));
      }
  }

  static String value(Xpp3Dom parent, String name) {
    Xpp3Dom child = parent.getChild(name);
    return child == null || child.getValue() == null ? null : child.getValue().trim();
  }

  static Dependency plain(Dependency d) {
    Dependency copy = new Dependency();
    copy.setGroupId(checked(d.getGroupId(), "a group"));
    copy.setArtifactId(checked(d.getArtifactId(), "an artifact"));
    copy.setVersion(checked(d.getVersion(), "a version"));
    if (d.getType() != null) copy.setType(checked(d.getType(), "a type"));
    if (d.getClassifier() != null) copy.setClassifier(checked(d.getClassifier(), "a classifier"));
    if (d.getScope() != null) copy.setScope(checked(d.getScope(), "a scope"));
    for (Exclusion e : d.getExclusions()) {
      Exclusion x = new Exclusion();
      x.setGroupId("*".equals(e.getGroupId()) ? "*" : checked(e.getGroupId(), "a group"));
      x.setArtifactId("*".equals(e.getArtifactId()) ? "*" : checked(e.getArtifactId(), "an artifact"));
      copy.addExclusion(x);
    }
    return copy;
  }

  static void write(Model model, Set<String> own, Path target) throws Exception {
    Model flat = new Model();
    flat.setModelVersion("4.0.0");
    flat.setGroupId("keiko.fetch");
    flat.setArtifactId("fetch");
    flat.setVersion("1");
    String packaging = model.getPackaging();
    flat.setPackaging(Arrays.asList("jar", "war", "pom", "ejb", "ear").contains(packaging) ? packaging : "jar");
    for (Dependency d : model.getDependencies())
      if (!"system".equals(d.getScope()) && !own.contains(d.getGroupId() + ":" + d.getArtifactId() + ":" + d.getVersion()))
        flat.addDependency(plain(d));
    if (model.getDependencyManagement() != null) {
      DependencyManagement managed = new DependencyManagement();
      for (Dependency d : model.getDependencyManagement().getDependencies())
        if (d.getVersion() != null && !"system".equals(d.getScope())) managed.addDependency(plain(d));
      flat.setDependencyManagement(managed);
    }
    Build build = new Build();
    if (model.getBuild() != null) {
      for (Plugin p : model.getBuild().getPlugins()) {
        String key = p.getGroupId() + ":" + p.getArtifactId() + ":" + p.getVersion();
        // Dependencies the project adds to the plugin Keiko runs would be loaded into it.
        if (own.contains(key) || "maven-dependency-plugin".equals(p.getArtifactId())) continue;
        Plugin copy = new Plugin();
        copy.setGroupId(checked(p.getGroupId(), "a group"));
        copy.setArtifactId(checked(p.getArtifactId(), "an artifact"));
        if (p.getVersion() != null) copy.setVersion(checked(p.getVersion(), "a version"));
        for (Dependency d : p.getDependencies()) if (!"system".equals(d.getScope())) copy.addDependency(plain(d));
        build.addPlugin(copy);
      }
    }
    flat.setBuild(build);
    try (Writer out = Files.newBufferedWriter(target)) { new MavenXpp3Writer().write(out, flat); }
  }
}
`;
