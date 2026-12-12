class Inshellisense < Formula
  desc "IDE style command line auto complete"
  homepage "https://github.com/microsoft/inshellisense"
  version "0.1.1"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.1/microsoft-inshellisense-darwin-arm64-0.1.1.tgz"
      sha256 "27efad01ff6c69cb690261651dc5369fcc6f56e805b1b4c43401e66c034138c7"
    end

    on_intel do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.1/microsoft-inshellisense-darwin-x64-0.1.1.tgz"
      sha256 "2740a9dbd2e6c3df0b0a0532eb704ecc32819735ef2d1e431437fccdce2a080c"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.1/microsoft-inshellisense-linux-arm64-0.1.1.tgz"
      sha256 "534cc033fdee06bf1bbda31e08a8dd584f284146b09cdb8695497078acdb3ddf"
    end

    on_intel do
      url "https://github.com/microsoft/inshellisense/releases/download/0.1.1/microsoft-inshellisense-linux-x64-0.1.1.tgz"
      sha256 "7055b0cf161eb2fb50e874b72bc77c4bce0d04d547089db64e17a7fbe1031a35"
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
	