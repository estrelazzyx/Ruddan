// FR-INS-09. 只在构建机需要 Go。实际业务和服务管理由同一版 Node 启动器完成。
package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

//go:embed payload.tar.gz
var payload []byte

//go:embed manifest.json
var manifest []byte

type entry struct {
	Path, Mode, SHA256 string
	Size               int64
}

type release struct {
	Files []entry
	Links map[string]string
}

const prefix = "app/current/"
const launcher = prefix + "install/lib/launcher.mjs"

func (item entry) permission() fs.FileMode {
	if item.Mode == "755" {
		return 0700
	}
	return 0600
}

func valid(name string) bool {
	return fs.ValidPath(name) && name != "." && !strings.ContainsAny(name, "\\:\x00")
}

// 不从压缩包接受链接。工作区链接只根据内嵌清单中的固定包名和目标建立。
func (r *release) index() (map[string]entry, map[string]string, error) {
	files := make(map[string]entry)
	links := make(map[string]string)
	for _, item := range r.Files {
		_, duplicate := files[item.Path]
		if duplicate || !valid(item.Path) || item.Size < 0 || (item.Mode != "755" && item.Mode != "644") {
			return nil, nil, errors.New("单文件清单含无效条目")
		}
		files[item.Path] = item
	}
	if !runnable(files[runtimeFile]) || files[launcher].Size == 0 {
		return nil, nil, errors.New("没有可运行的 Node 或启动器")
	}
	for name, target := range r.Links {
		if !valid(name) || !valid(target) || !strings.HasPrefix(name, "@marina/") ||
			strings.Count(name, "/") != 1 || name != "@marina/"+filepath.Base(target) ||
			(filepath.Dir(target) != "packages" && filepath.Dir(target) != "apps") ||
			files[prefix+target+"/package.json"].Size == 0 {
			return nil, nil, errors.New("单文件清单含无效工作区")
		}
		links[prefix+"node_modules/"+name] = "../../" + target
	}
	return files, links, nil
}

func writeEntry(root string, item entry, reader io.Reader) error {
	path := filepath.Join(root, item.Path)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, item.permission())
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(out, reader)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	if n != item.Size {
		return fmt.Errorf("文件长度不符 %s", item.Path)
	}
	return closeErr
}

func (r *release) unpack(root string, links map[string]string) error {
	z, err := gzip.NewReader(bytes.NewReader(payload))
	if err != nil {
		return err
	}
	defer z.Close()
	t := tar.NewReader(z)
	for _, item := range r.Files {
		header, err := t.Next()
		if err != nil {
			return err
		}
		if header.Typeflag != tar.TypeReg || header.Name != item.Path || header.Size != item.Size {
			return fmt.Errorf("单文件内容与清单不符 %s", item.Path)
		}
		if err = writeEntry(root, item, t); err != nil {
			return err
		}
	}
	if _, err := t.Next(); err != io.EOF {
		return errors.New("程序包含清单外的条目")
	}
	if _, err := io.Copy(io.Discard, z); err != nil {
		return err
	}
	for name, target := range links {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		if err := os.Symlink(target, path); err != nil {
			return err
		}
	}
	return nil
}

func verifyFile(path string, item entry) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	n, err := io.Copy(hash, file)
	if err != nil {
		return err
	}
	if n != item.Size || fmt.Sprintf("%x", hash.Sum(nil)) != item.SHA256 {
		return fmt.Errorf("文件校验失败 %s", item.Path)
	}
	return nil
}

// 核对整个版本目录，包括新增文件与实际链接目标。状态、日志和用户配置都留在此目录之外。
func verify(root string, files map[string]entry, links map[string]string) error {
	checked := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		name = filepath.ToSlash(name)
		if d.IsDir() {
			return privateDir(path)
		}
		if expected, ok := links[name]; ok {
			target, err := os.Readlink(path)
			if err != nil || target != expected {
				return fmt.Errorf("工作区链接不符 %s", name)
			}
			checked++
			return nil
		}
		item, found := files[name]
		info, err := d.Info()
		if err != nil || !found || !info.Mode().IsRegular() || !filePermissions(path, info, item) || info.Size() != item.Size {
			return fmt.Errorf("额外文件或属性不符 %s", name)
		}
		checked++
		return verifyFile(path, item)
	})
	if err == nil && checked != len(files)+len(links) {
		return errors.New("单文件缓存不完整")
	}
	return err
}

func privateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || !directoryPermissions(path, info) {
		return fmt.Errorf("程序目录必须由当前用户所有，且只有自己可写 %s", path)
	}
	return nil
}

func prepare(home string) (string, error) {
	var r release
	if err := json.Unmarshal(manifest, &r); err != nil {
		return "", err
	}
	files, links, err := r.index()
	if err != nil {
		return "", err
	}
	base := filepath.Join(home, "standalone")
	if err := os.Mkdir(base, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return "", err
	}
	if err := privateDir(base); err != nil {
		return "", err
	}
	dir := filepath.Join(base, fmt.Sprintf("%x", sha256.Sum256(manifest)))
	if _, err := os.Lstat(dir); errors.Is(err, fs.ErrNotExist) {
		stage, err := os.MkdirTemp(base, ".install-")
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(stage)
		if err = r.unpack(stage, links); err != nil {
			return "", err
		}
		if err = verify(stage, files, links); err != nil {
			return "", err
		}
		// 并行首次启动只有一个完整目录生效。其余进程核对已提交的同一版本。
		if err = os.Rename(stage, dir); err == nil {
			return dir, nil
		} else if _, statErr := os.Lstat(dir); statErr != nil {
			return "", err
		}
	}
	if err = verify(dir, files, links); err != nil {
		return "", fmt.Errorf("%w。请检查该版本目录，移走后再运行 %s", err, dir)
	}
	return dir, nil
}

func start() error {
	home := os.Getenv("MARINA_HOME")
	if home == "" {
		user, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		home = filepath.Join(user, ".marina")
	}
	home, err := filepath.Abs(home)
	if err != nil {
		return err
	}
	if home == filepath.Dir(home) {
		return errors.New("安装根目录不能是文件系统根目录")
	}
	if err = os.MkdirAll(home, 0700); err != nil {
		return err
	}
	if err = privateDir(home); err != nil {
		return err
	}
	home, err = filepath.EvalSymlinks(home)
	if err != nil {
		return err
	}
	dir, err := prepare(home)
	if err != nil {
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if err = os.Setenv("MARINA_HOME", home); err != nil {
		return err
	}
	if err = os.Setenv("MARINA_SINGLE_EXE", executable); err != nil {
		return err
	}
	node := filepath.Join(dir, runtimeFile)
	args := append([]string{node, filepath.Join(dir, launcher)}, os.Args[1:]...)
	return runNode(dir, node, args)
}

func main() {
	if err := start(); err != nil {
		fmt.Fprintln(os.Stderr, "ruddan:", err)
		os.Exit(1)
	}
}
