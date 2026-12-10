---
title: Publishing
description: How to publish jars, wars and ears to a Maven repository with a sync target, and what the generated POM records.
---

A `sync` target publishes the project's jars, wars and ears to a Maven repository manager, such as
Nexus, Artifactory, Reposilite or a company repository, as `mvn deploy` does, or to
[Maven Central](#publishing-to-maven-central). Each is uploaded with a POM that fabr generates
from what the target requires.

```
maven_repository @corp {
  url = https://maven.corp.example.com/releases;
}

sync release {
  @corp:com.example:greeter-api:1.0.0 = greeter_api;
  @corp:com.example:greeter:1.0.0 = greeter;
}
```

```sh
fabr build release    # produce what would be uploaded, without uploading
fabr sync release     # publish it
```

## Coming from Maven or Gradle

| With Maven or Gradle | In fabr |
|---|---|
| `mvn deploy` / `gradle publish` | `fabr sync <target>`. |
| `<distributionManagement>` / `publishing { repositories { … } }` | A `maven_repository` the `sync` entries name, with its `publish_url` where uploads go to another URL; see [Where uploads go](#where-uploads-go). |
| `central-publishing-maven-plugin` | A `sync` entry for `@mvn`; see [Publishing to Maven Central](#publishing-to-maven-central). |
| `groupId`, `artifactId` and `version` in the POM | The coordinate written in the `sync` entry: `@corp:<group>:<artifact>:<version>`. |
| A hand-written POM | Generated, from the target's dependencies and its `metadata`. |
| `mvn deploy -DskipTests`, a dry run | `fabr build` on the `sync` target, then `fabr ls`, `cat` or `cp`. |
| Modules deployed together | Several entries in one `sync`; dependencies between them get the right versions. |
| `maven-source-plugin` / `withSourcesJar()`, `maven-javadoc-plugin` / `withJavadocJar()` | The repository's `auto_attach`; see [Sources and javadoc jars](#sources-and-javadoc-jars). |
| An artifact with a classifier | An entry with the classifier after the artifact: `@corp:<group>:<artifact>/<classifier>:<version>`. |
| Credentials in `settings.xml` | The same file; see [Credentials](/reference/java/dependencies/#credentials). |
| `maven-gpg-plugin` / Gradle's `signing` plugin | The repository's `sign`; see [Signing](#signing). |
| Native jars classified by platform (`natives-linux`, `${os.detected.classifier}`) | A `variants` set; see [Native code for several platforms](#native-code-for-several-platforms). |
| A `-SNAPSHOT` version | Not published: every published version is a release, which never changes once uploaded. |

## What is uploaded

For each entry, at its path in the repository's layout (`com/example/greeter/1.0.0/`):

- The artifact: the target's jar, or a war or ear, named `<artifact>-<version>.jar`.
- A POM, `<artifact>-<version>.pom`, generated as below.
- Any [classified jars](#sources-and-javadoc-jars), such as `<artifact>-<version>-sources.jar`.
- Where it [selects among platform variants](#native-code-for-several-platforms), a Gradle
  Module Metadata file, `<artifact>-<version>.module`.
- An `.md5` and a `.sha1` checksum beside each.
- Where the repository [signs](#signing), an `.asc` signature beside the artifact, the POM, the `.module` and each classified jar.

The package's `maven-metadata.xml` is brought up to date with the new version, and the POM is
uploaded last of all, after its checksums, so a version is visible only once everything else is
there. An entry whose POM is already in the repository is reported as already synced, and nothing
is uploaded.

`fabr build release` produces all of these without uploading. `fabr ls release` lists the
entries, and `fabr ls` of an entry lists its files:

```sh
fabr ls release
# @corp:com.example/greeter:1.0.0
fabr ls release:@corp:com.example/greeter:1.0.0
# com/example/greeter/1.0.0/greeter-1.0.0.jar
# com/example/greeter/1.0.0/greeter-1.0.0.pom
# …
```

## Where uploads go

A `sync` uploads to the repository's `url`, or to its `publish_url` where it has one, as Maven's
`<distributionManagement>` does: a repository manager often reads from a group and takes uploads
at a releases repository. Uploads sign in as the `settings.xml` server `publish_id` names, by
default the repository's `id`.

```
maven_repository @corp {
  url = https://nexus.corp.example.com/repository/maven-public;
  publish_url = https://nexus.corp.example.com/repository/maven-releases;
}
```

## Sources and javadoc jars

A repository's `auto_attach` lists the jars a `sync` publishes beside each artifact it publishes
there, by their classifiers, as Maven's source and javadoc plugins add them:

```
maven_repository @corp {
  url = https://maven.corp.example.com/releases;
  auto_attach = sources javadoc;
}
```

With it, an entry for `greeter` also uploads `greeter-1.0.0-sources.jar`, the target's
[sources](/reference/java/packaging/#javadoc-and-sources) (`fabr sources greeter`), and
`greeter-1.0.0-javadoc.jar`, its javadoc (`fabr doc greeter`). A `jar_package` and a
`war_package` have both; a target with no sources or javadoc, such as an `ear_package`, has
neither. A javadoc error fails the `sync`, as it fails `mvn deploy` with the javadoc plugin on.
Without `auto_attach`, nothing is published beside an artifact.

A jar of your own is published with an entry naming its classifier after the artifact, with a
`/`:

```
sync release {
  @corp:com.example:greeter:1.0.0 = greeter;
  @corp:com.example:greeter/sources:1.0.0 = greeter<BUILD_OPERATION=sources>;
  @corp:com.example:greeter/tests:1.0.0 = greeter_tests;
}
```

This is how a [dependency on a classified jar](/reference/java/dependencies/#classified-jars) is
written too. It differs from Maven's and Gradle's own spellings, which put the classifier in a
fourth `:` part; in fabr a part after the version selects files, as in any reference, and a
coordinate written that way is an error that says how to write it.

A file other than a jar is named with its extension after an `@`, as a
[dependency on one](/reference/java/dependencies/#files-other-than-jars) is:
`@corp:com.example:greeter/dist@zip:1.0.0`. The entry's content is packed into the jar or zip, or,
where it is one file of that extension, is that file; content for another extension must be that
one file. An entry for a
classifier `auto_attach` lists takes its place. The artifact the jar belongs beside must be
published by the same `sync`: `cannot publish @corp:com.example/greeter/sources:1.0.0: the release
publishes no com.example:greeter:1.0.0 for it to be beside`.

## Native code for several platforms

A library with native code, such as a JNI library or a bundled program, is usually published as a
jar of Java classes with one jar per platform beside it, classified by the platform:
`mylib-1.0.0-linux-x86_64.jar`, as JavaFX, netty-tcnative and LWJGL publish. In fabr you declare
the platforms once, as a [`variants` set](/reference/js/publishing/#a-program-for-several-platforms),
the library depends on the set, and the release publishes both:

```
go_program mytool { srcs = example.com/mytool; }

# The jar for one platform: the program, built for whatever TARGET it is built for.
jar_package mytool-bin { resources = mytool:* -> bin/*; }

variants mytool-native {
  linux-x86_64 = mytool-bin<TARGET=x86_64-unknown-linux-gnu>;
  osx-aarch_64 = mytool-bin<TARGET=aarch64-apple-macosx>;
  windows-x86_64 = mytool-bin<TARGET=x86_64-pc-windows-msvc>;
}

jar_package mylib { srcs = src/main/java:**/*.java; deps = mytool-native; }

sync release {
  @corp:com.example:mylib:1.0.0 = mylib;
  @corp:com.example:mylib/mytool-native:1.0.0 = mytool-native;
}
```

- **The set's entry names the set where each variant's name goes.** Here it is the classifier, so
  each variant is a jar of `mylib` classified by its name: `mylib-1.0.0-linux-x86_64.jar`,
  `mylib-1.0.0-osx-aarch_64.jar` and `mylib-1.0.0-windows-x86_64.jar`. As for any
  [classified file](#sources-and-javadoc-jars), a variant whose build is no jar is packed into
  one, and `mylib/mytool-native@zip` publishes each as a zip instead. An entry naming something
  else is an error: `'…' publishes the variant set mytool-native, so must name it`.
- **The library selects among them**, in its POM and `.module` (below), requiring each variant as
  it requires the set: from `deps`, a compile dependency; from `runtime_deps`, a runtime one;
  from `provided_deps`, a provided one.
- **Inside the project**, `mylib` builds against the variant for its own platform, as any
  dependent of a `variants` set does.

### How a consumer gets the right jar

- **Maven picks the jar for the machine it runs on, with nothing for the consumer to write.**
  `mylib`'s POM has a profile per variant, activated by that variant's operating system and
  architecture (`<activation><os>`, as JavaFX's POMs do), adding the variant's jar. A plain
  `<dependency>` on `com.example:mylib:1.0.0` gets `mylib-1.0.0.jar` and, on an Apple silicon
  Mac, `mylib-1.0.0-osx-aarch_64.jar`.
- **Gradle picks a platform's jar only where the consumer asks for a platform.** `mylib`'s
  `.module` has variants per platform, for compiling and for running, carrying Gradle's
  `org.gradle.native.operatingSystem` and `org.gradle.native.architecture` attributes, beside its
  ordinary ones. Gradle ignores the POM's profiles, and a Java project asks for no platform, so it
  gets the ordinary variant, `mylib-1.0.0.jar` alone. To get the native jar, set the attributes on
  the configuration, `runtimeClasspath` and, where `mylib` requires the set to compile against
  (`deps`), `compileClasspath` too:

  ```kotlin
  configurations.runtimeClasspath {
      attributes {
          attribute(OperatingSystemFamily.OPERATING_SYSTEM_ATTRIBUTE, objects.named<OperatingSystemFamily>("macos"))
          attribute(MachineArchitecture.ARCHITECTURE_ATTRIBUTE, objects.named<MachineArchitecture>("aarch64"))
      }
  }
  ```

  or name the classifier: `runtimeOnly("com.example:mylib:1.0.0:osx-aarch_64")`. This is the
  same as for LWJGL's and JavaFX's native jars.
- **fabr** reads the `.module` as Gradle does: a project requiring `mylib` gets its ordinary
  variant.

A variant is published for the platform its `TARGET` names. A variant with a
[guard](/reference/js/publishing/#a-program-for-several-platforms) is published for the platform its
reference builds it for, which its guard must admit, or where its reference sets no `TARGET`, for
every platform its guard admits; a guard on anything but `TARGET` is refused:

| `TARGET` | Profile activation | Gradle attributes |
|---|---|---|
| `x86_64-unknown-linux-gnu` | `<name>linux</name>`, `<arch>amd64</arch>` | `linux`, `x86-64` |
| `aarch64-unknown-linux-gnu` | `<name>linux</name>`, `<arch>aarch64</arch>` | `linux`, `aarch64` |
| `x86_64-apple-macosx` | `<name>mac os x</name>`, `<arch>x86_64</arch>` | `macos`, `x86-64` |
| `aarch64-apple-macosx` | `<name>mac os x</name>`, `<arch>aarch64</arch>` | `macos`, `aarch64` |
| `x86_64-pc-windows-msvc` | `<family>windows</family>`, `<arch>amd64</arch>` | `windows`, `x86-64` |

**Name variants with os-maven-plugin's classifiers** (`linux-x86_64`, `linux-aarch_64`,
`osx-x86_64`, `osx-aarch_64`, `windows-x86_64`): a Maven build using
[os-maven-plugin](https://github.com/trustin/os-maven-plugin) can then name the jar as
`${os.detected.classifier}`.

### Each variant at a coordinate of its own

An entry naming the set as its artifact publishes each variant at a coordinate of its own, named
as the variant is, in the entry's group and at its version, as on npm:

```
sync release {
  @corp:com.example:mylib:1.0.0 = mylib;
  @corp:com.example:mytool-native:1.0.0 = mytool-native;
}
```

Here the set's variants are best named as artifacts (`mylib-linux-x86_64`), since that is what
they become: `com.example:mylib-linux-x86_64:1.0.0` and so on. Each is an artifact like any
entry's, so each variant's build must be a jar (here `mytool-bin`, a `jar_package`). `mylib`'s POM profiles and its
`.module` require the platform's coordinate in place of a classified jar, and consumers get it as
above. Nothing is published at `com.example:mytool-native` itself. A library depending on the set
needs the set in the same `sync`, as for any package of the project it depends on, else
publishing fails with `no version to record for 'mytool-native:mylib-linux-x86_64', which is
built in this project`.

### What cannot be told apart

Maven and Gradle select a jar by operating system and architecture alone. Publishing fails where
they cannot tell two variants apart or cannot select one:

- **Two variants for one platform**, such as a glibc and a musl build for `x86_64` Linux:
  `variants 'linux-gnu' and 'linux-musl' of mytool-native both run on linux x86-64, which Maven
  and Gradle cannot tell apart`. Publish one of them; a static build runs on either.
- **A variant selected by anything but `TARGET`**, such as `<BUILD_TYPE=debug>` on an unguarded
  variant: `Maven cannot publish a variant selected by BUILD_TYPE`. Guard the variant on `TARGET`.
- **A platform no JVM runs on**, such as Android: `the guard <TARGET=…> admits no platform Maven
  can name`.

## Signing

`sign = on` publishes an `.asc` signature beside each artifact, POM, `.module` and classified jar, as
[`maven-gpg-plugin`](https://maven.apache.org/plugins/maven-gpg-plugin/) does. The key is read from
`MAVEN_GPG_KEY`, else `~/maven-signing-key.key`, and its passphrase from `MAVEN_GPG_PASSPHRASE`.

## Publishing to Maven Central

A `sync` entry for `@mvn` publishes to Maven Central:

```
sync release {
  @mvn:com.example:greeter:1.0.0 = greeter;
}
```

`@mvn` is declared with `publish_type = portal`, which uploads through Central's
[Publisher Portal](https://central.sonatype.org/publish/publish-portal-guide/), as
`central-publishing-maven-plugin` does, and with `sign = on` and `auto_attach = sources javadoc`.
You need what [Central requires](https://central.sonatype.org/publish/requirements/), with your
Portal user token in `~/.m2/settings.xml` as server `central`.

`staging = on` has the Portal hold the deployment for you to publish or drop on its
[Deployments page](https://central.sonatype.com/publishing/deployments), like the plugin's
`autoPublish=false`. To set it, declare `@mvn` yourself:

```
maven_repository @mvn {
  url = ${MAVEN_CENTRAL_REPO_URL};
  publish_type = portal;
  publish_id = central;
  sign = on;
  auto_attach = sources javadoc;
  staging = on;
}
```

## The generated POM

The POM records the coordinate, and one `<dependency>` for each of the target's `deps`,
`provided_deps`, `optional_provided_deps`, `runtime_deps` and `compile_api_deps`:

| The target's | In the POM |
|---|---|
| `deps` | A dependency. |
| `provided_deps` | A dependency with `<scope>provided</scope>`. |
| `optional_provided_deps` | A dependency with `<optional>true</optional>`. |
| `runtime_deps` | A dependency with `<scope>runtime</scope>`. |
| `compile_api_deps` | A dependency, as Gradle writes `compileOnlyApi` in a POM: Maven has no scope for a dependency compiled against and not run with, so a Maven build of your consumer also installs it. |
| A BOM in any of them | An `import` in `<dependencyManagement>`. |
| `compile_deps`, `test_deps`, `processors` | Nothing. |

A dependency is recorded with the version written on it. One written without a version, which a
BOM gave, is recorded with the version the build selected. A dependency on another target in the
project is recorded with the coordinate the same `sync` publishes it under, so both must be in
the `sync`; otherwise publishing fails with `no version to record for 'greeter_api', which is
built in this project`. That holds when one entry is published alone, too:
`fabr sync 'release:@corp:com.example:greeter:1.0.0'` records `greeter_api` at the coordinate the
`sync` gives it.

### Project information

A `jar_package`'s `metadata` gives the rest of the POM: what Maven Central and repository
browsers show about the package. Each entry is a POM element. A string is its text, and a block
holds its child elements. `licenses`, `developers`, `contributors`, `mailingLists`,
`otherArchives` and `roles` are lists: give one block for each item, and `roles` its words.

```
jar_package greeter {
  srcs = src/main/java:**/*.java;
  metadata = {
    name = Greeter;
    description = "Says hello, politely";
    url = https://example.com/greeter;
    licenses = { name = Apache-2.0; url = https://www.apache.org/licenses/LICENSE-2.0; } { name = MIT; };
    developers = { id = jsmith; name = Jo Smith; roles = lead developer; };
    scm = { url = https://github.com/example/greeter; };
  }
}
```

Elements fabr writes itself (`modelVersion`, `groupId`, `artifactId`, `version`, `packaging`,
`dependencies`, `dependencyManagement`) and those only a build reads (`parent`, `modules`,
`properties`, `build`, `reporting`, `profiles`, `repositories`, `pluginRepositories`,
`distributionManagement`) are errors in `metadata`.

## Not supported

- `-SNAPSHOT` versions, on Central's snapshot repository or any other.
- **Sources and javadoc jars for a variant's own coordinate**, so publishing each variant at a
  coordinate of its own does not meet Maven Central's requirements: publish to Central with the
  variants classified beside the library (`@mvn:<group>:<library>/<set>:<version>`).
- **Publishing a variant set from several machines to Maven Central.** Central takes a
  coordinate's files in one deployment, so one `sync` must build every classified jar.
