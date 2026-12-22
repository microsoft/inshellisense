class Inshellisense < Formula
  desc "IDE style command line auto complete"
  homepage "https://github.com/microsoft/inshellisense"
  version "0.1.3"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.3/microsoft-inshellisense-darwin-arm64-0.1.3.tgz"
      sha256 "7cc7a7e2b3647756c3c654a1eae135efa45c417b759a8787222af719b6392f6e"
    end

    on_intel do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.3/microsoft-inshellisense-darwin-x64-0.1.3.tgz"
      sha256 "760b67d36c5939544e873232177529c93f20a4d647b0ce13035c06c155bbdd59"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.3/microsoft-inshellisense-linux-arm64-0.1.3.tgz"
      sha256 "8cbf8d424a4e8a47435dc5d1a135177a2548af4931367624151e5ada76705916"
    end

    on_intel do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.3/microsoft-inshellisense-linux-x64-0.1.3.tgz"
      sha256 "5b54cfccff8aabf01d07063980da7597220b24b33a31dc50dca018658d1828bd"
    end
  end

  def install
    binary = Dir["inshellisense-*"].fetch(0)
    bin.install binary => "inshellisense"
    bin.install_symlink "inshellisense" => "is"
  end

  test do
    system bin/"inshellisense", "--version"
  end
end
	